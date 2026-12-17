import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // H8: Next.js truncates cloned request bodies at its default
  // `proxyClientMaxBodySize` of 10 MB (Next 16.2.9), so the upload
  // handler's own 20 MB cap was unreachable — every file in the 10–20 MB
  // band died in `formData()` parsing with a misleading 500. 32 MB leaves
  // headroom for the multipart envelope around a 25 MB file, so the
  // handler's 20 MB check governs and answers 413. (The older name for
  // this knob, `middlewareClientMaxBodySize`, is deprecated in Next 16.)
  experimental: {
    proxyClientMaxBodySize: '32mb',

    // Landing JS diet (P1 perf fix, 2026-11-29): lucide-react and
    // framer-motion both ship barrel entry points; without this the
    // landing bundle pulls the whole icon set / motion runtime in.
    // NOTE: top-level `optimizePackageImports` is REJECTED by this
    // Next version's config validation (16.2.9 warns "Unrecognized
    // key"); the experimental location is the one it accepts.
    // Measured by the perf probe before/after.
    optimizePackageImports: ["lucide-react", "framer-motion"],
  },
  // The Vercel Hobby plan allows 12 serverless functions, so entry
  // points are folded: webhooks, triggers/check and forms into the
  // internal /api/orchestrate dispatch, executions into /api/runs — the
  // public URLs stay exactly as documented.
  async rewrites() {
    return [
      // Test-webhook registration (Lane A5): the specific register path
      // must come BEFORE the generic /api/webhooks/:workflowId/:mode
      // rewrite, or the :mode slot would swallow 'test' and 404.
      { source: '/api/webhooks/:workflowId/test/register', destination: '/api/orchestrate/webhooks/:workflowId/test/register' },
      { source: '/api/webhooks/:workflowId/:mode', destination: '/api/orchestrate/webhooks/:workflowId/:mode' },
      { source: '/api/triggers/check', destination: '/api/orchestrate/triggers/check' },
      { source: '/api/forms/:workflowId', destination: '/api/orchestrate/forms/:workflowId' },
      { source: '/api/executions/:id/resume', destination: '/api/runs/executions/:id/resume' },
      { source: '/api/executions', destination: '/api/runs/executions' },
    ]
  },

  // Security headers on every response (pages and API alike). Responses
  // used to carry only Cache-Control: no CSP, no HSTS, no framing or
  // MIME-sniffing guards. The CSP is deliberately pragmatic rather than
  // maximal: Next.js needs 'unsafe-inline'/'unsafe-eval' for its own
  // scripts, and the app loads its fonts from Google Fonts — everything
  // else is same-origin, with framing refused outright.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
              "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
              "font-src 'self' https://fonts.gstatic.com",
              "img-src 'self' data: blob: https:",
              "connect-src 'self' https: wss:",
              "frame-ancestors 'none'",
              "base-uri 'self'",
              "form-action 'self'",
            ].join('; '),
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          // The app uses no camera/microphone/geolocation (verified by
          // grep: no getUserMedia/geolocation call sites), so deny them
          // outright instead of leaving the browser default.
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
        ],
      },
    ]
  },

  // Native addons / Node-only code that must be required natively rather than
  // bundled: pdf-parse -> @napi-rs/canvas (compiled .node binding),
  // @huggingface/transformers -> onnxruntime-node (local embedding model).
  //
  // pdf-parse / pdfjs-dist are kept EXTERNAL on purpose. Bundling them was
  // tried and is worse: pdfjs resolves its worker as
  //   workerSrc ||= "./pdf.worker.mjs"   // relative to the importing chunk
  // so once bundled it looks for .next/server/chunks/pdf.worker.mjs, which is
  // never emitted, and every upload fails with
  //   Setting up fake worker failed: Cannot find module '.../chunks/pdf.worker.mjs'
  // Externally, that import resolves next to the real package and works.
  serverExternalPackages: [
    "pdf-parse",
    "pdfjs-dist",
    "@napi-rs/canvas",
    "@huggingface/transformers",
    "onnxruntime-node",
  ],

  // Files that Node File Trace under-reports for this route.
  //
  // Two separate traps, both invisible on Windows because the native
  // packages ship a different layout there:
  //
  //   sharp / onnxruntime / @napi-rs/canvas resolve their binaries through
  //   *runtime-computed* requires, which the static trace cannot follow:
  //     sharp        require(`@img/sharp-libvips-${platform}/lib`)
  //     onnxruntime  bin/napi-v6/${process.platform}/${process.arch}/...
  //     @napi-rs     require(`@napi-rs/canvas-${platform}-${arch}-${libc}`)
  //   On Vercel (linux-x64) sharp's libvips is a separate package, so
  //   `libvips-cpp.so.8.18.6` went missing and every /api/rag/* route 500'd
  //   at import time with "cannot open shared object file".
  //
  //   pdf-parse -> pdfjs-dist is worse: pdf-parse imports it only from inside
  //   its own bundle (PDFParse.js: `from 'pdfjs-dist/legacy/build/pdf.mjs'`),
  //   and the trace recorded exactly one file of pdfjs-dist - no
  //   pdf.worker.mjs, no cjs entry of pdf-parse - yet even that one file was
  //   absent from the deployed function. Every upload failed with
  //     Cannot find module '/var/task/node_modules/pdfjs-dist/legacy/build/pdf.mjs'
  //   which pdf-parse wrapped as "Setting up worker failed" and our handler
  //   surfaced as a 422 "could not extract text".
  //
  // The key MUST be `/api/*`, not the literal route `/api/[[...path]]`
  // and not `/api/rag/*`: Next matches keys with picomatch
  // (`contains: true`) against normalizeAppPath(entryName), which for this
  // route yields `/app/api/[[...path]]` — the `/app` prefix stays. Verified
  // 2026-12-07 with Next's own compiled picomatch: `/api/[[...path]]` and
  // `/api/rag/*` both return false, `/api/*` returns true. The old
  // `/api/rag/*` key worked while the rag routes were separate files and
  // silently stopped matching when everything folded into the catch-all —
  // that is the whole bug. The deployed function had 0 onnxruntime-node
  // files, 0 @napi-rs files, 0 .so files, and pdf-parse as 21 ESM JS files
  // only. Proven 2026-12-07 by simulating the exact traced set: embedding
  // load died in 95 ms with ERR_DLOPEN_FAILED libvips-cpp.so.8.18.6 and
  // PDF extraction died with "DOMMatrix is not defined".
  //
  // The globs are narrowed to linux-x64 on purpose. The literal
  // whole-package globs would add ~462 MB (onnxruntime-node/bin
  // all-platforms alone is ~301 MB) and blow the 50 MB compressed function
  // limit ~9x. The narrowed set below is ~35 MB gzipped (measured). Two
  // probe-proved exclusions: the TOP-LEVEL @img/sharp-libvips-linux-x64
  // (.so.8.17.3) is never loaded — only the NESTED copy the
  // transformers-bundled sharp resolves (.so.8.18.6) — and the musl sharp
  // .node is unused on glibc. (A further slimming that also dropped the
  // nested .so.8.18.6 was tested and REJECTED: the same embedding probe
  // fails without it, exactly as the current set does.)
  outputFileTracingIncludes: {
    "/api/*": [
      // onnxruntime-node native binding, linux-x64 only.
      "./node_modules/onnxruntime-node/bin/napi-v6/linux/x64/**/*",
      "./node_modules/onnxruntime-node/dist/**/*",
      "./node_modules/onnxruntime-node/lib/**/*",
      "./node_modules/onnxruntime-node/script/**/*",
      // The package.json itself: transformers requires 'onnxruntime-node'
      // by bare specifier, and without it Node cannot resolve the package
      // at all — probe-proved 2026-12-07 (EMBED FAILED "Cannot find module
      // 'onnxruntime-node'" with everything else present).
      "./node_modules/onnxruntime-node/package.json",
      // onnxruntime-common: the trace records only the ESM build; the node
      // build requires the CJS build.
      "./node_modules/onnxruntime-common/dist/cjs/**/*",
      // pdfjs needs the @napi-rs/canvas DOMMatrix polyfill, linux-x64-gnu only.
      "./node_modules/@napi-rs/canvas/**/*",
      "./node_modules/@napi-rs/canvas-linux-x64-gnu/**/*",
      // sharp's vendored libvips: ONLY the nested copy the transformers-bundled
      // sharp resolves (libvips-cpp.so.8.18.6). See the exclusions above.
      "./node_modules/@huggingface/transformers/node_modules/@img/sharp-libvips-linux-x64/**/*",
      // sharp's colour helper (top-level; the nested sharp resolves it here).
      "./node_modules/@img/colour/**/*",
      "./node_modules/pdf-parse/**/*",
      // pdfjs-dist: only the legacy build pdf-parse imports, plus the worker.
      "./node_modules/pdfjs-dist/legacy/**/*",
      "./node_modules/pdfjs-dist/build/pdf.worker.min.mjs",
    ],
  },
};

export default nextConfig;
