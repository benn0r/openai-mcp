// Signs in through the mock OpenID provider and approves MCP consent with plain HTTP, the way a browser would:
// a cookie jar, the login redirect chain, the consent form with its CSRF token. Used by the unit tests and the
// container end-to-end check.

/** A minimal cookie jar for one origin. */
export class Jar {
  cookies = new Map();
  store(res) {
    for (const header of res.headers.getSetCookie?.() ?? []) {
      const [pair] = header.split(";");
      const index = pair.indexOf("=");
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1);
      if (/max-age=0|expires=thu, 01 jan 1970/i.test(header) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

/** Follows redirects by hand so that cookies are kept; returns the final response. */
export async function follow(jar, url, init = {}, origin) {
  let target = new URL(url);
  let options = init;
  for (let hop = 0; hop < 10; hop++) {
    const sameSite = origin && target.origin === origin;
    const res = await fetch(target, {
      ...options,
      redirect: "manual",
      headers: { ...(options.headers ?? {}), ...(sameSite && jar.header() ? { Cookie: jar.header() } : {}) },
    });
    if (sameSite) jar.store(res);
    if (res.status < 300 || res.status >= 400) return { res, url: target };
    target = new URL(res.headers.get("location"), target);
    options = {};
  }
  throw new Error("Too many redirects");
}

/**
 * Signs in as the given identity, starting from any app URL (e.g. /app/login or a consent page); returns the
 * jar with the session cookie and the final response.
 */
export async function signIn(base, user, start = `${base}/app/login`, jar = new Jar()) {
  const origin = new URL(base).origin;
  let { res, url } = await follow(jar, start, {}, origin);
  if (url.origin !== origin) {
    // At the identity provider's sign-in form: post the identity with the hidden fields of the request.
    const form = new URLSearchParams();
    for (const name of ["redirect_uri", "state", "nonce", "code_challenge"])
      form.set(name, url.searchParams.get(name) ?? "");
    form.set("name", user.name);
    form.set("email", user.email);
    await res.text();
    ({ res, url } = await follow(
      jar,
      url,
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form },
      origin,
    ));
  }
  return { jar, res, url };
}

/** The web API's CSRF token for a signed-in jar. */
export async function csrfOf(base, jar) {
  const res = await fetch(`${base}/api/me`, { headers: { Cookie: jar.header() } });
  if (res.status !== 200) throw new Error(`/api/me returned ${res.status}`);
  return (await res.json()).csrf;
}

/** Runs the OAuth flow for a registered client as the user; returns the redirect with the code. */
export async function authorize(base, user, params, decision = "allow", jar) {
  const authorizeUrl = new URL(`${base}/authorize`);
  for (const [name, value] of Object.entries(params)) authorizeUrl.searchParams.set(name, value);
  const signedIn = await signIn(base, user, authorizeUrl.href, jar);
  const html = await signedIn.res.text();
  if (!signedIn.url.pathname.endsWith("/oauth/consent"))
    throw new Error(`Expected the consent page, got ${signedIn.url}`);
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  const posted = await fetch(signedIn.url, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: signedIn.jar.header(),
      Origin: new URL(base).origin,
    },
    body: new URLSearchParams({ csrf, decision }),
  });
  return { html, response: posted, location: posted.headers.get("location"), jar: signedIn.jar };
}
