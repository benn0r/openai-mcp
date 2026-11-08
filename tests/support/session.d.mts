export class Jar {
  cookies: Map<string, string>;
  store(res: Response): void;
  header(): string;
}

export interface TestUser {
  name: string;
  email: string;
}

export function follow(
  jar: Jar,
  url: string | URL,
  init?: RequestInit,
  origin?: string,
): Promise<{ res: Response; url: URL }>;

export function signIn(
  base: string,
  user: TestUser,
  start?: string,
  jar?: Jar,
): Promise<{ jar: Jar; res: Response; url: URL }>;

export function csrfOf(base: string, jar: Jar): Promise<string>;

export function authorize(
  base: string,
  user: TestUser,
  params: Record<string, string>,
  decision?: string,
  jar?: Jar,
): Promise<{ html: string; response: Response; location: string | null; jar: Jar }>;
