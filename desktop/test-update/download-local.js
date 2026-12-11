// Full updater chain against a local feed: find 1.0.4, download the real
// installer, verify its sha512. It never runs the installer.
const { app } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('node:path');
const os = require('node:os');
app.disableHardwareAcceleration();
app.setPath('userData', path.join(os.tmpdir(), 'cove-updater-test'));

app.whenReady().then(async () => {
  autoUpdater.autoDownload = false;
  autoUpdater.forceDevUpdateConfig = true;
  autoUpdater.currentVersion = '1.0.3';
  autoUpdater.updateConfigPath = path.join(__dirname, 'dev-app-update.yml');
  autoUpdater.on('download-progress', (p) => {
    const step = Math.floor(p.percent / 25) * 25;
    if (step > (globalThis.last ?? -1)) {
      globalThis.last = step;
      console.log(`progress ${step}% ${Math.round(p.transferred / 1048576)} MB`);
    }
  });
  autoUpdater.on('update-downloaded', (info) => {
    console.log(`downloaded ${info.version} file=${info.downloadedFile}`);
    setTimeout(() => app.quit(), 1500);
  });
  try {
    const found = await autoUpdater.checkForUpdates();
    console.log(`found ${found?.updateInfo?.version} newer=${found?.updateInfo?.version !== '1.0.3'}`);
    await autoUpdater.downloadUpdate();
  } catch (error) {
    console.log(`error ${String(error?.message ?? error)}`);
    app.quit();
  }
});
