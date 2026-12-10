import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PdfTemplate } from '../src/index.js';

const root = path.resolve(import.meta.dirname, '..');
const heroDir = path.join(root, 'scripts', 'hero');
const systemFontsDir = '/usr/share/fonts/truetype/noto';

function chrome(args: string[]): void {
  const profile = mkdtempSync(path.join(tmpdir(), 'hero-chrome-'));
  try {
    execFileSync('google-chrome', [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--allow-file-access-from-files',
      `--user-data-dir=${profile}`,
      ...args,
    ], { stdio: 'ignore' });
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

const templatePdf = path.join(heroDir, 'template.pdf');
chrome(['--no-pdf-header-footer', `--print-to-pdf=${templatePdf}`, `file://${path.join(heroDir, 'certificate.html')}`]);

const template = await PdfTemplate.load(readFileSync(templatePdf));
const fonts = Object.fromEntries(template.placeholders().map((item) => [
  item.fontName,
  readFileSync(path.join(systemFontsDir, item.fontName.includes('Italic') ? 'NotoSerifDisplay-Italic.ttf' : 'NotoSerifDisplay-Regular.ttf')),
]));
const { pdf, report } = await template.fill({
  'Full Name': 'John Doe',
  Course: 'Introduction to Data Analysis',
  Date: 'December 9, 2026',
}, { fonts });
const outputPdf = path.join(heroDir, 'output.pdf');
writeFileSync(outputPdf, pdf);
console.log(report.replaced.map((item) => `${item.key}: ${item.font}, ${item.alignment}`).join('\n'));

for (const [source, name] of [[templatePdf, 'template'], [outputPdf, 'output']] as const) {
  execFileSync('pdftoppm', ['-r', '110', '-png', '-singlefile', source, path.join(heroDir, name)]);
}

chrome(['--window-size=1600,622', `--screenshot=${path.join(root, 'docs', 'hero.png')}`, `file://${path.join(heroDir, 'hero.html')}`]);
