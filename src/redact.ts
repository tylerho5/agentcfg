import { CREDENTIAL_WORDS } from "./policy/parse.js";

// Never echo a credential: a URL's userinfo carries a token as often as its password, a query or fragment
// parameter can carry one, and external tools such as git quote the whole URL back in their diagnostics.
// The names are the classifier's, plus the password synonym `passwd` and the `sig` of a presigned URL, so a
// name the classifier knows is always masked.
const REDACTED_NAME = `(?:${[...CREDENTIAL_WORDS, "passwd", "sig"].join("|")})`;
const NAME_PARAM = new RegExp(`([?&;#][^=&;#\\s]*${REDACTED_NAME}[^=&;#\\s]*=)[^&;#\\s]*`, "gi");
const OPAQUE_FRAGMENT = /#(?=[A-Za-z0-9._~-]*[A-Za-z])(?=[A-Za-z0-9._~-]*[0-9])[A-Za-z0-9._~-]{20,}/g;

// Diagnostics receive free text, not a parsed URL, so this is three textual passes.
export function redactUrl(url: string): string {
  return url
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]*@/gi, "$1[redacted]@")
    .replace(NAME_PARAM, "$1[redacted]")
    .replace(OPAQUE_FRAGMENT, "#[redacted]");
}
