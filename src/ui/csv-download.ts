/**
 * Sanitiza un nombre de archivo para descarga CSV segura en macOS / iPadOS / iOS.
 */
export function sanitizeCsvFilename(rawName: string): string {
  const withoutExt = rawName.trim().replace(/\.csv$/i, '');
  const slug = withoutExt
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
  return `${slug || 'export'}.csv`;
}

/**
 * Descarga un archivo CSV en el navegador (compatible con Safari macOS e iPadOS).
 * Revoca el ObjectURL de forma diferida para evitar cancelaciones en Safari.
 */
export function downloadCsv(filename: string, csvContent: string): void {
  const safeName = sanitizeCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = safeName;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}
