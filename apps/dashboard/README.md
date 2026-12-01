# Thread Atlas landing page

Use the release VSIX and the production Vite build for launch review.

```sh
pnpm package:vsix
pnpm -C apps/dashboard build
pnpm -C apps/dashboard preview --host 127.0.0.1
```

The build includes the VSIX in the site’s downloads directory when the package is present. Without a local package, the download control links to GitHub Releases. The landing page, GitHub README, and packaged listing share the same walkthrough image.
