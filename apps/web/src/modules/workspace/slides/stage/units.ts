export const EMU_PER_PX = 9525;
export const px = (emu: number) => emu / EMU_PER_PX;
export const degrees = (angle: number) => angle / 60_000;
export const ratio = (share: number) => share / 100_000;
/** Without the trailing digits of a division, so styles and paths stay short. */
export const round = (value: number) => Math.round(value * 1000) / 1000;
