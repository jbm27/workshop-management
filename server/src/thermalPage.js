/** Xprinter XP-470B: 4-inch desktop thermal, 203 DPI, max print width 108 mm. */

export const MM_TO_PT = 72 / 25.4;

/** Usable print width of the XP-470B (mm). */
export const THERMAL_WIDTH_MM = 108;

/** Side margin (mm). Leaves ~100 mm of content; well inside 108 mm max print width. */
export const THERMAL_MARGIN_MM = 4;

/**
 * Page height (mm). Thermal rolls are continuous; we paginate if a slip is longer.
 * 250 mm is a typical long label / short receipt.
 */
export const THERMAL_PAGE_HEIGHT_MM = 250;

export const THERMAL_WIDTH_PT = THERMAL_WIDTH_MM * MM_TO_PT;
export const THERMAL_MARGIN_PT = THERMAL_MARGIN_MM * MM_TO_PT;
export const THERMAL_PAGE_HEIGHT_PT = THERMAL_PAGE_HEIGHT_MM * MM_TO_PT;
export const THERMAL_CONTENT_WIDTH_PT = THERMAL_WIDTH_PT - 2 * THERMAL_MARGIN_PT;

/** QR on thermal: ~20 mm at 203 DPI ≈ 160 dots — scannable, does not crowd the slip. */
export const THERMAL_QR_SIZE_PT = 20 * MM_TO_PT;

export function thermalPageSize() {
  return [THERMAL_WIDTH_PT, THERMAL_PAGE_HEIGHT_PT];
}
