import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { PDFDocument, StandardFonts, rgb } from '@pdfme/pdf-lib';

export const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
const privateFixturesDir = path.join(fixturesDir, 'private');

export function fixture(name: string): Uint8Array {
  return readFileSync(path.join(fixturesDir, name));
}

export function hasPrivateFixture(name: string): boolean {
  return existsSync(path.join(privateFixturesDir, name));
}

export function privateFixture(name: string): Uint8Array {
  return readFileSync(path.join(privateFixturesDir, name));
}

export function font(name: string): Uint8Array {
  return readFileSync(path.join(fixturesDir, 'fonts', name));
}

export const testFonts = {
  'Lato-Regular': font('Lato-Regular.ttf'),
  'Lato-Bold': font('Lato-Bold.ttf'),
  'Lato-Italic': font('Lato-Italic.ttf'),
  'Montserrat-Regular': font('Montserrat-Regular.ttf'),
  'Montserrat-SemiBold': font('Montserrat-SemiBold.ttf'),
};

export const certificateValues = {
  'Nome do Aluno': 'Maria Clara Antunes de Souza',
  'Nome do Curso': 'Inglês Avançado para Negócios',
  'Data de Conclusão': '9 de dezembro de 2026',
  'Código de Verificação': 'UNI-7F3K-92QX',
};

export function compact(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, '');
}

export async function makePdf(lines: { text: string; x: number; y: number; size?: number }[]): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const page = document.addPage([600, 400]);
  const helvetica = await document.embedFont(StandardFonts.Helvetica);
  page.drawRectangle({ x: 0, y: 0, width: 600, height: 400, color: rgb(0.95, 0.9, 0.8) });
  for (const line of lines) {
    page.drawText(line.text, { x: line.x, y: line.y, size: line.size ?? 18, font: helvetica });
  }
  return document.save();
}

export const ENCRYPTED_PDF = new TextEncoder().encode([
  '%PDF-1.4',
  '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
  '2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj',
  '3 0 obj << /Filter /Standard /V 1 /R 2 /O <00> /U <00> /P -4 >> endobj',
  'trailer << /Root 1 0 R /Encrypt 3 0 R >>',
  '%%EOF',
].join('\n'));
