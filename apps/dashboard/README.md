# Thread Atlas landing page

Use the six platform VSIXs and the production Vite build for launch review.

```sh
pnpm package:vsix --target all
pnpm -C apps/dashboard build
pnpm -C apps/dashboard preview --host 127.0.0.1
```

The build includes each available VSIX for the current version in the site’s downloads directory. The install section lists all six platforms and links to GitHub Releases. The landing page, GitHub README, and packaged listing share the same walkthrough image.
