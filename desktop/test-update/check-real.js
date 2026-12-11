// Ask the real published feed what version it offers. Nothing is installed.
const { app } = require('electron');
const { autoUpdater } = require('electron-updater');

app.whenReady().then(async () => {
  autoUpdater.autoDownload = false;
  autoUpdater.forceDevUpdateConfig = true;
  autoUpdater.currentVersion = '1.0.2';
  autoUpdater.updateConfigPath = require('node:path').join(
    __dirname,
    '..',
    'release',
    'win-unpacked',
    'resources',
    'app-update.yml',
  );
  try {
    const result = await autoUpdater.checkForUpdates();
    const info = result?.updateInfo;
    console.log(
      JSON.stringify({
        appVersion: app.getVersion(),
        feedVersion: info?.version ?? null,
        files: info?.files?.map((f) => ({ url: f.url, size: f.size })) ?? [],
        isNewer: Boolean(info?.version && info.version !== '1.0.2'),
      }),
    );
  } catch (error) {
    console.log(JSON.stringify({ error: String(error?.message ?? error) }));
  }
  app.quit();
});
