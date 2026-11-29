import { NextRequest, NextResponse } from "next/server";

// Strict CSP with a per-request nonce. Next.js reads the nonce from the request's CSP header and stamps it on
// its own inline/bootstrap scripts; 'strict-dynamic' lets those scripts load the remaining chunks.
// style-src-attr allows the style="" attributes React renders (bar widths, drift positions); no inline <script>
// or <style> without the nonce is allowed. The HTTPS-only directive is added in production mode
// (ZIAD_PRODUCTION=true) so the local http demo keeps working.
function contentSecurityPolicy(nonce: string) {
  const production = process.env.ZIAD_PRODUCTION === "true";
  const development = process.env.NODE_ENV === "development";
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ""}`,
    `style-src 'self' 'nonce-${nonce}'`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(production ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

export function proxy(request: NextRequest) {
  const headers = new Headers(request.headers);
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const policy = contentSecurityPolicy(nonce);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", policy);
  if (request.nextUrl.pathname.startsWith("/ar")) {
    headers.set("x-ziad-locale", "ar");
  } else {
    headers.set("x-ziad-locale", "en");
  }
  if (request.nextUrl.pathname === "/") {
    const stored = request.cookies.get("ziad_locale")?.value;
    const browserLanguage = (request.headers.get("accept-language") ?? "")
      .split(",")
      .map((value) => {
        const [tag, preference] = value.trim().split(";");
        return {
          language: tag.split("-")[0].toLowerCase(),
          quality: preference ? Number(preference.trim().replace(/^q=/i, "")) : 1,
        };
      })
      .filter(({ language, quality }) => (language === "en" || language === "ar") && quality > 0 && quality <= 1)
      .sort((a, b) => b.quality - a.quality)[0]?.language;
    const chosen = stored === "ar" || stored === "en" ? stored : browserLanguage;
    const response = NextResponse.redirect(new URL(chosen === "ar" ? "/ar" : "/en", request.url));
    response.headers.set("Vary", "Accept-Language, Cookie");
    return response;
  }
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

// Every page, including the 404 page; static assets, the image optimizer and the health probe need no policy.
export const config = {
  matcher: ["/((?!api/|_next/static|_next/image|health|favicon.ico).*)"],
};
