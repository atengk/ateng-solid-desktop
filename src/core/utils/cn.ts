import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * Tailwind CSS v4 类名安全合并工具。
 *
 * @author Ateng
 * @since 2026-12-30
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
