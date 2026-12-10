import { PdfPlaceholdersError } from './errors.js';

export type Matrix =readonly [number, number, number, number, number, number];

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

export function multiply(first: Matrix, second: Matrix): Matrix {
  const [a1, b1, c1, d1, e1, f1] = first;
  const [a2, b2, c2, d2, e2, f2] = second;
  return [
    a1 * a2 + b1 * c2,
    a1 * b2 + b1 * d2,
    c1 * a2 + d1 * c2,
    c1 * b2 + d1 * d2,
    e1 * a2 + f1 * c2 + e2,
    e1 * b2 + f1 * d2 + f2,
  ];
}

export function translate(tx: number, ty: number): Matrix {
  return [1, 0, 0, 1, tx, ty];
}

const MIN_DETERMINANT = 1e-12;

export function isInvertible(matrix: Matrix): boolean {
  return Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) >= MIN_DETERMINANT;
}

export function invert(matrix: Matrix): Matrix {
  const [a, b, c, d, e, f] = matrix;
  const determinant = a * d - b * c;
  if (Math.abs(determinant) < MIN_DETERMINANT) {
    throw new PdfPlaceholdersError('INVALID_PDF', 'The PDF places text with an invalid transformation and cannot be processed.');
  }
  return [
    d / determinant,
    -b / determinant,
    -c / determinant,
    a / determinant,
    (c * f - d * e) / determinant,
    (b * e - a * f) / determinant,
  ];
}

export function applyToPoint(matrix: Matrix, x: number, y: number): [number, number] {
  const [a, b, c, d, e, f] = matrix;
  return [x * a + y * c + e, x * b + y * d + f];
}

export function isIdentity(matrix: Matrix): boolean {
  return matrix.every((value, index) => Math.abs(value - IDENTITY[index]) < 1e-9);
}
