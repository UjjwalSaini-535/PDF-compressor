'use strict';

/**
 * Desktop wrapper: starts the compressor server inside the app on a random
 * local port (loopback only) and shows the UI in its own window.
 * Run with:  npm run desktop
 */
const { app, BrowserWindow, shell, dialog } = require('electron');
const { createServer } = require('../server');

let server = null;

async function start() {
  try {
    server = await createServer({ port: 0, host: '127.0.0.1' });
  } catch (err) {
    dialog.showErrorBox('PDF Compressor', `Could not start the compressor:\n${err.message}`);
    app.quit();
    return;
  }

  const win = new BrowserWindow({
    width: 1100,
    height: 820,
    minWidth: 560,
    minHeight: 600,
    title: 'PDF Compressor',
    autoHideMenuBar: true,
    webPreferences: {
      plugins: true, // Chromium's built-in PDF viewer, used by the preview
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Downloads (single PDFs and ZIPs) go through the normal "Save as" flow.
  win.webContents.session.on('will-download', (_event, item) => {
    item.setSaveDialogOptions({ title: 'Save compressed file', defaultPath: item.getFilename() });
  });

  // Never navigate away from the app; open external links in the browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(server.url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(server.url)) event.preventDefault();
  });

  await win.loadURL(server.url);

  // `PDFC_SMOKE=1 npm run desktop`: start, run one real compression inside
  // Electron (checks the native image library loads here), print, quit.
  if (process.env.PDFC_SMOKE) {
    try {
      const { compressPdf } = require('../src/compressor');
      const { makeImagePdf } = require('../test/fixtures/make-fixture');
      const r = await compressPdf(await makeImagePdf(), 40);
      const title = await win.webContents.executeJavaScript('document.title');
      console.log(`SMOKE OK url=${server.url} title="${title}" achieved=${r.achievedPercent}% level=${r.level}`);
    } catch (err) {
      console.log(`SMOKE FAILED ${err.stack}`);
    }
    win.close();
  }
}

app.whenReady().then(start);

app.on('window-all-closed', async () => {
  if (server) await server.close();
  app.quit();
});
