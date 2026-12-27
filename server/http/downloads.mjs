// First-party desktop download routes. Rust Preview is the default Windows
// app and redirects to its rolling installer. The standard Electron app keeps
// a small disk cache and manifest checks, so releases can be served without
// hitting GitHub on every click.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { RUST_PREVIEW, VERSIONS, installer } from '../pages.mjs';
import { take } from '../rate.mjs';

export function installDownloadRoutes(app) {
  const DOWNLOAD_CACHE = path.join(os.tmpdir(), 'cove-downloads');

  // Cove Rust Preview is the default Windows app. The rolling pre-release
  // always holds the current installer under one stable name, so these links
  // survive in-app updates. /download/windows and /download/exe stay as stable
  // first-party addresses for the default app.
  app.get(
    ['/download/windows', '/download/exe', '/download/rust', '/download/rust/exe'],
    (req, res) => {
      const downloadAddress = req.clientIp || req.socket.remoteAddress || 'unknown';
      if (!take(`download-rust:${downloadAddress}`, 12, 60 * 60_000)) {
        return res.status(429).send('Too many downloads. Try again later.');
      }
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, RUST_PREVIEW.downloadUrl);
    },
  );

  // The standard Electron app stays available at /download/standard and
  // /download/electron. The browser sees covevoice.com, and the route always
  // reads latest.yml, so a new release needs no page edit. The first click in a
  // region fills a small disk cache; later clicks are served from the app and
  // do not depend on GitHub again. This also keeps an LFS quota or a short
  // GitHub outage from breaking the standard download button.
  app.get(
    ['/download/standard', '/download/standard/exe', '/download/electron', '/download/electron/exe'],
    async (req, res) => {
      const latest = installer();
      // The manifest is ours, but this keeps a hand-edited or damaged file name
      // from becoming a path or a header injection.
      const file = /^Cove-[A-Za-z0-9._-]+\.exe$/.test(latest.file)
        ? latest.file
        : `Cove-${VERSIONS.desktop}-setup.exe`;
      // Ask for the exact version, not the stable alias. During a release the
      // stable alias can still point at the old installer while latest.yml already
      // names the new one. The raw build is a fallback until the release exists.
      const version = /^\d+(?:\.\d+)*$/.test(latest.version) ? latest.version : null;
      const release = version
        ? `https://github.com/btwfrost/cove/releases/download/v${version}/${encodeURIComponent(file)}`
        : 'https://github.com/btwfrost/cove/releases/latest/download/Cove-setup.exe';
      const fallback = `https://github.com/btwfrost/cove/raw/main/desktop/builds/${encodeURIComponent(file)}`;
      const cached = path.join(DOWNLOAD_CACHE, file);

      // A 117 MB file is not a page. A dozen clicks an hour is plenty for one
      // person and stops a script from turning the download into free egress.
      const downloadAddress = req.clientIp || req.socket.remoteAddress || 'unknown';
      if (!take(`download:${downloadAddress}`, 12, 60 * 60_000)) {
        return res.status(429).send('Too many downloads. Try again later.');
      }

      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${file}"`);
      res.setHeader('Cache-Control', 'public, max-age=300');

      try {
        const stat = await fs.promises.stat(cached);
        if (stat.size > 0 && (!latest.size || stat.size === latest.size)) {
          res.setHeader('Content-Length', stat.size);
          const fileStream = fs.createReadStream(cached);
          fileStream.on('error', () => res.destroy());
          return fileStream.pipe(res);
        }
        // A cache left by an older manifest must not be served under a new name.
        await fs.promises.rm(cached, { force: true });
      } catch {
        /* no cache yet */
      }

      try {
        const get = (url) =>
          fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
        let remote = await get(release);
        if (!remote.ok || !remote.body) {
          await remote.body?.cancel().catch(() => undefined);
          remote = await get(fallback);
        }
        if (!remote.ok || !remote.body) throw new Error(`download ${remote.status}`);

        // Fetch the whole file to disk first, and check it against the manifest.
        // A client that cancels leaves no half-written cache, and a release that
        // still has the previous installer is refused instead of handed out.
        await fs.promises.mkdir(DOWNLOAD_CACHE, { recursive: true });
        const temp = `${cached}.${process.pid}.${Date.now()}.part`;
        try {
          const hash = latest.sha512 ? crypto.createHash('sha512') : null;
          const meter = new Transform({
            transform(chunk, _encoding, callback) {
              hash?.update(chunk);
              callback(null, chunk);
            },
          });
          await pipeline(Readable.fromWeb(remote.body), meter, fs.createWriteStream(temp));
          const written = await fs.promises.stat(temp);
          if (latest.size && written.size !== latest.size) {
            throw new Error(`size ${written.size}, expected ${latest.size}`);
          }
          if (hash && hash.digest('base64') !== latest.sha512) {
            throw new Error('SHA-512 does not match latest.yml');
          }
          await fs.promises.rename(temp, cached);
        } catch (error) {
          await fs.promises.rm(temp, { force: true }).catch(() => undefined);
          throw error;
        }
        const stat = await fs.promises.stat(cached);
        res.setHeader('Content-Length', stat.size);
        const fileStream = fs.createReadStream(cached);
        fileStream.on('error', () => res.destroy());
        fileStream.pipe(res);
      } catch (error) {
        console.error('[download]', error.message);
        if (res.headersSent) res.destroy();
        else res.redirect(302, release);
      }
    },
  );
}
