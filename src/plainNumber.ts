// =============================================================================
// HYDRA-UMC-SERVER - src/plainNumber.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// How the settings of the environment are read as numbers: plain ASCII digits only. `Number()` also takes "0x50", "1e3", "80.0", "+80" and
// "Infinity" as numbers and `parseInt()` takes "10abc" as 10, so a setting written in another notation would be read as a different value
// than the text says. Surrounding blanks are ignored; any other text is NaN, which every caller already treats as "not a valid number".

/** A whole number written as ASCII digits, or NaN. */
export function plainWhole(text: string | undefined): number {
  const trimmed = text?.trim();
  return trimmed !== undefined && /^[0-9]{1,15}$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

/** A number written as ASCII digits with an optional decimal part (`30`, `0.25`), or NaN. */
export function plainNumber(text: string | undefined): number {
  const trimmed = text?.trim();
  return trimmed !== undefined && /^[0-9]{1,15}(?:\.[0-9]{1,15})?$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}
