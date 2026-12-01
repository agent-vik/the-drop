/** Map elapsed time to 0–1 progress along a drop of duration `duration`. */
export function fallProgress(elapsed: number, duration: number): number {
	const t = Math.min(Math.max(elapsed, 0), duration);
	return (t / duration) ** 2;
}

/**
 * On-screen free fall (galleries 1 and 4a share this).
 * With the 2.5D monumental tracking camera, both galleries use the authentic
 * real-world ~50 m Pisa tower free-fall duration at Earth g = 9.8 m/s² (~3.2 s).
 */
export const TOWER_FALL_SECONDS = 3.2;

/** Fake Aristotle durations: same felt g as the tower, heavier lands first. */
export const ARISTOTLE_FALL = [
	[0.53, 0.85],
	[0.53, 0.67, 0.85],
	[0.42, 0.53, 0.85]
] as const;

export const INCLINE = {
	quarter: 2.45,
	half: 3.46,
	full: 4.9,
	/** Seconds of projectile flight after the beam tip, into the dish. */
	flight: 0.5,
	/** Pause in the dish before reset. */
	rest: 2
} as const;
