import type { NextConfig } from "next";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const supabaseWs = supabaseUrl.replace(/^https:/, "wss:");

// Content-Security-Policy — an allowlist-based baseline, not the strictest
// possible (nonce-based) CSP. Every external host below is something the app
// actually loads at runtime, checked against the real code, not guessed:
//   - Razorpay: checkout.js is loaded via next/script on /checkout
//     (app/(storefront)/checkout/page.tsx), and its modal opens its own
//     frames/XHRs to other razorpay.com subdomains during payment.
//   - Cloudinary: the only image host (next.config's own images.remotePatterns
//     already restricts next/image to this account). It's also the only
//     video host — components/storefront/two-video-section.tsx and the
//     admin homepage-video picker (components/admin/cloudinary-video-picker.tsx)
//     both render <video src="https://res.cloudinary.com/…">, which needs its
//     own media-src allowance (no directive here means the browser falls
//     back to default-src 'self' for <video>/<audio>, silently blocking
//     playback — this was already broken for the public storefront's video
//     section before this picker existed). The admin image picker (shared
//     across categories/banners/collections/products) also loads
//     Cloudinary's Upload Widget script client-side
//     (lib/cloudinary/widget-client.ts, https://widget.cloudinary.com) and
//     that widget uploads directly to Cloudinary's API from the browser —
//     both need a *.cloudinary.com allowance, not just img-src.
//   - Supabase: every supabase-js call (auth, session refresh) is an XHR to
//     this project's URL. Google sign-in itself is a full top-level page
//     navigation (see components/storefront/google-signin-button.tsx), not an
//     embedded resource, so it needs no CSP allowance of its own.
// `unsafe-inline` on script/style is a pragmatic baseline — Next.js's inline
// bootstrap scripts and Tailwind's inline styles need it; the strict fix is a
// per-request nonce threaded through middleware, which is a bigger change
// than this pass. This still blocks the common case (a third-party script
// injected via XSS that isn't already one of the hosts below).
const CSP = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' https://checkout.razorpay.com https://*.razorpay.com https://*.cloudinary.com`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://res.cloudinary.com",
  "media-src 'self' https://res.cloudinary.com",
  "font-src 'self' data:",
  // api.postalpincode.in: the checkout form looks up a typed pincode's state/city in the
  // browser (lib/checkout/india-postal.ts). Without it here that lookup was blocked
  // from the day this policy shipped (#181), so state/city never auto-filled.
  `connect-src 'self' ${supabaseUrl} ${supabaseWs} https://*.razorpay.com https://*.cloudinary.com https://api.postalpincode.in`.trim(),
  "frame-src 'self' https://*.razorpay.com",
  "frame-ancestors 'none'",
  "form-action 'self' https://accounts.google.com",
  "base-uri 'self'",
  "object-src 'none'",
].join("; ");

const nextConfig: NextConfig = {
  images: {
    // next/image refuses remote hosts unless allowlisted. All product,
    // banner, and brand media is served from this Cloudinary account —
    // the pathname pin keeps other Cloudinary accounts' assets out of
    // our image optimizer.
    remotePatterns: [
      {
        protocol: "https",
        hostname: "res.cloudinary.com",
        pathname: "/dnlzgwzeo/**",
      },
    ],
  },

  async redirects() {
    return [
      {
        // A second address for the same site, used only inside the login-code
        // SMS: telecom (DLT) reviewers rejected templates twice with "proper
        // entity name not mention in the given link" — shopaarna.in doesn't
        // spell the business name (Aarna Label) out. Anyone who opens this
        // address is sent on to the real site, path and query kept, so nobody
        // ends up signing in on a second host (Google sign-in and the auth
        // emails only know shopaarna.in). Temporary (307) on purpose: easy to
        // undo. Needs the subdomain added to the Vercel project + a DNS record.
        source: "/:path*",
        has: [{ type: "host", value: "aarnalabel.shopaarna.in" }],
        destination: "https://shopaarna.in/:path*",
        permanent: false,
      },
    ];
  },

  async headers() {
    return [
      {
        // Applies to every route — storefront, admin, and API alike.
        source: "/(.*)",
        headers: [
          { key: "Content-Security-Policy", value: CSP },
          // Belt-and-suspenders alongside frame-ancestors above — older
          // browsers that don't support CSP frame-ancestors still respect this.
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), interest-cohort=()",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
