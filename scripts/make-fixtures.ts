import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const sourceDir = path.join(root, 'test', 'fixtures', 'src');
const fixturesDir = path.join(root, 'test', 'fixtures');

function exportWithChrome(): void {
  const profile = mkdtempSync(path.join(tmpdir(), 'chrome-fixture-'));
  try {
    execFileSync('google-chrome', [
      '--headless=new',
      '--disable-gpu',
      '--no-pdf-header-footer',
      '--allow-file-access-from-files',
      `--user-data-dir=${profile}`,
      `--print-to-pdf=${path.join(fixturesDir, 'chrome-gradient.pdf')}`,
      `file://${path.join(sourceDir, 'certificate.html')}`,
    ], { stdio: 'ignore' });
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

function exportWithInkscape(): void {
  execFileSync('inkscape', [
    path.join(sourceDir, 'certificate.svg'),
    '--export-type=pdf',
    `--export-filename=${path.join(fixturesDir, 'inkscape-gradient.pdf')}`,
  ], { stdio: 'ignore' });
}

function exportWithLibreOffice(): void {
  const workDir = mkdtempSync(path.join(tmpdir(), 'soffice-fixture-'));
  try {
    execFileSync('soffice', [
      `-env:UserInstallation=file://${workDir}/profile`,
      '--headless',
      '--convert-to',
      'pdf:draw_pdf_Export',
      '--outdir',
      workDir,
      path.join(sourceDir, 'certificate.svg'),
    ], { stdio: 'ignore' });
    copyFileSync(path.join(workDir, 'certificate.pdf'), path.join(fixturesDir, 'libreoffice-gradient.pdf'));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

exportWithChrome();
exportWithInkscape();
exportWithLibreOffice();
