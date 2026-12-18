const puppeteer = require('puppeteer');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { PDFDocument } = require('pdf-lib');
const pageSpec = require('../../../frontend/src/shared/documentPageSpec.json');

/**
 * Resolves the target A4 orientation ('portrait' | 'landscape') from explicit
 * options or from the assembled HTML's <meta name="das-page-orientation"> / @page CSS.
 */
function detectHtmlOrientation(html, options = {}) {
  const explicit = options && options.orientation
    ? String(options.orientation).trim().toLowerCase()
    : '';
  if (explicit === 'landscape' || explicit === 'portrait') {
    return explicit;
  }
  if (/<meta[^>]+name=["']das-page-orientation["'][^>]+content=["']landscape["']/i.test(html)) {
    return 'landscape';
  }
  if (/@page\s*\{[^}]*size:\s*A4\s+landscape/i.test(html)) {
    return 'landscape';
  }
  return 'portrait';
}

const execFileAsync = promisify(execFile);

let sharedBrowser = null;
let launchPromise = null;

/**
 * Check whether the browser is still connected.
 *
 * Supports both newer and older Puppeteer versions.
 */
function isBrowserConnected(browser) {
  if (!browser) {
    return false;
  }

  // Newer Puppeteer versions
  if (typeof browser.connected === 'boolean') {
    return browser.connected;
  }

  // Older Puppeteer versions
  if (typeof browser.isConnected === 'function') {
    return browser.isConnected();
  }

  return false;
}

/**
 * Get a shared Chromium browser.
 *
 * Puppeteer automatically finds the Chrome browser that was
 * installed with:
 *
 * npm install && npx puppeteer browsers install chrome
 *
 * No executablePath is specified.
 */
async function getBrowser() {
  // Reuse existing browser.
  if (isBrowserConnected(sharedBrowser)) {
    return sharedBrowser;
  }

  // Prevent multiple simultaneous Chrome launches.
  if (!launchPromise) {
    launchPromise = (async () => {
      console.log('[pdfGenerator] Launching Puppeteer Chrome...');

      const browser = await puppeteer.launch({
        headless: true,

        /*
         * Required for Render/Linux container environments.
         */
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
        ],

        /*
         * Give Chrome enough time to start on Render.
         */
        timeout: 60000,
      });

      console.log(
        '[pdfGenerator] Chrome started successfully.'
      );

      /*
       * If Chrome crashes or disconnects,
       * allow the next request to start a new browser.
       */
      browser.on('disconnected', () => {
        console.warn(
          '[pdfGenerator] Chrome browser disconnected.'
        );

        if (sharedBrowser === browser) {
          sharedBrowser = null;
        }
      });

      return browser;
    })().finally(() => {
      launchPromise = null;
    });
  }

  sharedBrowser = await launchPromise;

  return sharedBrowser;
}

/**
 * Convert HTML into an A4 PDF.
 *
 * @param {string} html Complete HTML document
 * @returns {Promise<Buffer>} PDF buffer
 */
async function htmlToPdfBuffer(html, options = {}) {
  if (!html || typeof html !== 'string') {
    throw new Error(
      'htmlToPdfBuffer requires a valid HTML string.'
    );
  }

  const orientation = detectHtmlOrientation(html, options);
  const isLandscape = orientation === 'landscape';
  const orientationSpec = (pageSpec.orientations && pageSpec.orientations[orientation]) || {
    pageWidthPx: isLandscape ? 1123 : 794,
    pageHeightPx: isLandscape ? 794 : 1123,
  };

  const browser = await getBrowser();

  let page = null;

  try {
    /*
     * Create a new page for this PDF request.
     */
    page = await browser.newPage();

    /*
     * A4 viewport matching the document's selected Portrait/Landscape orientation.
     */
    await page.setViewport({
      width: orientationSpec.pageWidthPx,
      height: orientationSpec.pageHeightPx,
      deviceScaleFactor: 1,
    });

    /*
     * Load the complete HTML document.
     */
    await page.setContent(html, {
      waitUntil: 'networkidle0',
      timeout: 60000,
    });

    /*
     * Wait for fonts to finish loading.
     *
     * This is particularly useful for:
     * - Amharic (Ethiopic)
     * - Arabic
     * - Chinese
     * - Other Unicode characters
     */
    await page.evaluate(async () => {
      if (document.fonts) {
        await document.fonts.ready;
        const fontFaces = Array.from(document.fonts.values());
        await Promise.all(
          fontFaces.map(f => {
            if (f.status === 'unloaded') {
              return f.load().catch(() => {});
            }
            return Promise.resolve();
          })
        );
        await document.fonts.ready;
      }
    });

    /*
     * Allow the browser to finish final layout/font rendering.
     */
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });

    /*
     * Extract compact bottom-left corner footer (QR + Verification Code + date) if present.
     * Rendered separately inside the bottom 20mm paper margin on the final page so it
     * NEVER pushes a 1-page template to 2 pages or a 2-page template to 3 pages.
     */
    const cornerFooterPayload = await page.evaluate(() => {
      const tpl = document.getElementById('das-corner-footer');
      if (!tpl) return null;
      const htmlStr = tpl.innerHTML ? tpl.innerHTML.trim() : '';
      if (!htmlStr) return null;
      const headStyles = Array.from(document.querySelectorAll('head style, head link[rel="stylesheet"]'))
        .map((el) => el.outerHTML)
        .join('\n');
      return { html: htmlStr, headStyles };
    });

    /*
     * Generate formal Microsoft Word-style A4 PDF with sequential page numbering.
     */
    const rawPdf = await page.pdf({
      format: 'A4',
      landscape: isLandscape,

      printBackground: true,

      /*
       * Respect @page CSS rules from the generated document.
       */
      preferCSSPageSize: true,

      /*
       * 20mm horizontal margins matching editor/preview width, 14mm top / 18mm bottom
       * so 1-page templates never overflow a trailing image or line onto page 2.
       */
      margin: {
        top: '14mm',
        bottom: '18mm',
        left: '20mm',
        right: '20mm',
      },

      /*
       * Automatic sequential page numbers in the printable footer area (1, 2, 3...)
       */
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate: '<div style="width: 100%; font-size: 9.5pt; font-family: \'Noto Sans\', Arial, sans-serif; color: #64748b; text-align: center; padding-bottom: 4mm; box-sizing: border-box;"><span class="pageNumber"></span></div>',
    });

    const mainPdfBuffer = Buffer.isBuffer(rawPdf) ? rawPdf : Buffer.from(rawPdf);

    if (!cornerFooterPayload) {
      return mainPdfBuffer;
    }

    // Render the compact bottom-left corner QR, verification link, code & date strip inside bottom margin
    const cornerHtml = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
${cornerFooterPayload.headStyles}
<style>
  @page {
    size: ${orientationSpec.widthMm}mm 14mm;
    margin: 0;
  }
  html, body {
    margin: 0 !important;
    padding: 0 !important;
    width: ${orientationSpec.widthMm}mm;
    height: 14mm;
    background: transparent !important;
    overflow: hidden;
  }
  .das-corner-strip {
    width: 100%;
    height: 14mm;
    padding: 0 12mm;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    direction: ltr;
    background: transparent !important;
  }
  .das-corner-left {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    justify-content: center;
    gap: 1.5px;
    max-width: 46%;
  }
  .das-corner-right {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    max-width: 40%;
  }
  .das-corner-strip .doc-generated-date {
    font-size: 6.5pt !important;
    font-style: italic !important;
    color: #475569 !important;
    margin: 0 !important;
    line-height: 1.15 !important;
  }
  .das-corner-strip .tamper-proof-footer,
  .das-corner-strip .delivery-verification-footer {
    margin: 0 !important;
    padding: 0 !important;
    border: none !important;
  }
</style>
</head>
<body>${cornerFooterPayload.html}</body>
</html>`;

    await page.setContent(cornerHtml, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.evaluate(async () => {
      if (document.fonts) await document.fonts.ready;
    });
    const rawCornerPdf = await page.pdf({
      width: `${orientationSpec.widthMm}mm`,
      height: '14mm',
      printBackground: true,
      omitBackground: true,
      preferCSSPageSize: true,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
      displayHeaderFooter: false,
    });

    const pdfDoc = await PDFDocument.load(mainPdfBuffer);
    const cornerDoc = await PDFDocument.load(rawCornerPdf);
    const cornerPages = cornerDoc.getPages();
    if (cornerPages.length > 0 && pdfDoc.getPageCount() > 0) {
      const [embeddedCorner] = await pdfDoc.embedPages([cornerPages[0]]);
      const pages = pdfDoc.getPages();
      const targetIndices = pages.length > 1 ? [0, pages.length - 1] : [0];
      for (const idx of targetIndices) {
        const targetPage = pages[idx];
        targetPage.drawPage(embeddedCorner, {
          x: 0,
          y: 6,
          width: targetPage.getWidth(),
          height: embeddedCorner.height,
        });
      }
    }
    const mergedBytes = await pdfDoc.save({ useObjectStreams: false });
    return Buffer.from(mergedBytes);
  } catch (error) {
    console.error(
      '[pdfGenerator] PDF generation error:',
      error
    );

    /*
     * If Chrome crashed, clear the shared browser.
     */
    if (!isBrowserConnected(browser)) {
      sharedBrowser = null;
    }

    throw error;
  } finally {
    /*
     * Close only this page.
     *
     * Keep Chrome running for the next PDF request.
     */
    if (page) {
      try {
        await page.close();
      } catch (error) {
        console.warn(
          '[pdfGenerator] Could not close PDF page:',
          error.message
        );
      }
    }
  }
}

/**
 * Close the shared browser.
 *
 * Useful when shutting down the application.
 */
async function closeBrowser() {
  if (!sharedBrowser) {
    return;
  }

  const browser = sharedBrowser;

  sharedBrowser = null;

  try {
    if (isBrowserConnected(browser)) {
      await browser.close();

      console.log(
        '[pdfGenerator] Chrome browser closed.'
      );
    }
  } catch (error) {
    console.warn(
      '[pdfGenerator] Error closing Chrome:',
      error.message
    );
  }
}

/**
 * Recommended Unicode fonts with cross-platform and web font patterns.
 */
const RECOMMENDED_UNICODE_FONTS = [
  {
    label: 'Arabic',
    pattern: /(noto sans arabic|noto naskh arabic|amiri|segoe ui|tahoma|traditional arabic)/i,
  },
  {
    label: 'Amharic / Ethiopic',
    pattern: /(noto sans ethiopic|abyssinica sil|nyala|ebrima)/i,
  },
  {
    label: 'Chinese (Simplified)',
    pattern: /(noto sans sc|noto sans cjk sc|microsoft yahei|simsun|simhei|wenquanyi)/i,
  },
];

/**
 * Check whether recommended Unicode fonts
 * are installed on the server.
 *
 * This is only a diagnostic check.
 * It will NEVER stop the server from starting.
 */
async function checkUnicodeFontsAvailable() {
  if (process.platform === 'win32') {
    // Windows provides Nyala (Amharic), Segoe UI (Arabic), and Microsoft YaHei (Chinese) by default,
    // backed up by Google Web Fonts CDN loaded dynamically inside the assembled HTML document.
    console.log(
      '[pdfGenerator] Unicode fonts: Windows native fonts (Nyala, Segoe UI, Microsoft YaHei) and Google Fonts CDN configured.'
    );
    return;
  }

  try {
    const { stdout } = await execFileAsync(
      'fc-list',
      [],
      {
        timeout: 5000,
      }
    );

    const missing = RECOMMENDED_UNICODE_FONTS
      .filter((font) => !font.pattern.test(stdout))
      .map((font) => font.label);

    if (missing.length > 0) {
      console.warn(
        `[pdfGenerator] Unicode font check: missing local Linux fonts for: ${missing.join(', ')}`
      );
      console.warn(
        '[pdfGenerator] Note: Documents will automatically load Google Fonts CDN fallbacks during PDF rendering.'
      );
      console.warn(
        '[pdfGenerator] For offline environments, see backend/FONTS.md for local font packages.'
      );
    } else {
      console.log(
        '[pdfGenerator] Unicode font check: all recommended fonts are available locally.'
      );
    }
  } catch (error) {
    /*
     * fc-list may not exist on some minimal environments.
     * Google Fonts CDN ensures rendering still succeeds.
     */
    console.log(
      '[pdfGenerator] Unicode fonts configured via Google Fonts CDN and platform fallbacks.'
    );
  }
}

/**
 * Export functions used by the application.
 */
module.exports = {
  htmlToPdfBuffer,
  closeBrowser,
  checkUnicodeFontsAvailable,
};