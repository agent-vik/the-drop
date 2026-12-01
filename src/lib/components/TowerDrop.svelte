<script lang="ts">
	import { fallProgress, TOWER_FALL_SECONDS } from '$lib/physics';

	export type Phase = 'idle' | 'holding' | 'falling' | 'landed' | 'faded';

	let {
		balls = 2,
		autoReset = false,
		showStopwatch = false,
		hideFloatingWatch = false,
		instantDrop = false,
		towerAlign = 'right',
		releaseHint = '',
		retryLabel = '',
		stopHint = '',
		rhythmHint = '',
		duration = TOWER_FALL_SECONDS,
		enableKeydown = true,
		phase = $bindable('idle'),
		clock = $bindable(0),
		stoppedAt = $bindable<number | null>(null),
		onLanded,
		onFaded,
		onTimed,
		children
	}: {
		balls?: 1 | 2;
		autoReset?: boolean;
		showStopwatch?: boolean;
		hideFloatingWatch?: boolean;
		instantDrop?: boolean;
		towerAlign?: 'left' | 'right' | 'center';
		releaseHint?: string;
		retryLabel?: string;
		stopHint?: string;
		rhythmHint?: string;
		duration?: number;
		enableKeydown?: boolean;
		phase?: Phase;
		clock?: number;
		stoppedAt?: number | null;
		onLanded?: () => void;
		onFaded?: () => void;
		onTimed?: (seconds: number | null) => void;
		children?: import('svelte').Snippet;
	} = $props();

	let progress = $state(0);
	let camProgress = $state(0);
	let groove = $state(true);

	let viewportH = $state(900);
	let viewportW = $state(1440);

	let start = $state(0);
	let frame = 0;
	let panFrame = 0;
	let fadeTimer: any = null;
	let resetTimer: any = null;
	let landedTriggered = false;

	function clamp(v: number, min: number, max: number) {
		return Math.min(Math.max(v, min), max);
	}

	function hermite(u: number, p0: number, m0: number, p1: number, m1: number) {
		const t = clamp(u, 0, 1);
		const t2 = t * t;
		const t3 = t2 * t;
		return (
			(2 * t3 - 3 * t2 + 1) * p0 +
			(t3 - 2 * t2 + t) * m0 +
			(-2 * t3 + 3 * t2) * p1 +
			(t3 - t2) * m1
		);
	}

	const isMobile = $derived(viewportW <= 900);

	// Monumental tower height: ~2.8x viewport height on desktop; constrained proportionally on mobile
	const towerMetrics = $derived.by(() => {
		const desiredH = clamp(viewportH * 2.8, 1750, 2950);
		const maxW = isMobile ? viewportW * 1.18 : viewportW * 0.92;
		const maxHFromWidth = maxW * (990 / 400);
		const towerH = Math.min(desiredH, maxHFromWidth);
		const towerW = towerH * (400 / 990);

		// Release ledge and stone plinth coordinates inside tower image (ratio of towerH)
		const ballStartY = 0.1405 * towerH;
		const ballEndY = 0.962 * towerH;

		// Horizontal placement anchored around drop path (80.8% of towerW)
		let dropTargetX = viewportW * 0.8;
		if (towerAlign === 'left') {
			dropTargetX = isMobile ? viewportW * 0.72 : viewportW * 0.44;
		} else if (towerAlign === 'center') {
			dropTargetX = viewportW * 0.56;
		} else {
			dropTargetX = isMobile ? viewportW * 0.84 : viewportW * 0.8;
		}
		const towerLeft = dropTargetX - 0.808 * towerW;

		return { towerH, towerW, ballStartY, ballEndY, towerLeft };
	});

	// Three-phase C1-continuous upward tracking camera
	const camera = $derived.by(() => {
		const { towerH, towerW, ballStartY, ballEndY } = towerMetrics;

		// At idle on mobile, leave top space above the belfry for Room 4.1 console or Room 1 callout
		const topReserve = isMobile
			? towerAlign === 'left'
				? Math.max(viewportH * 0.38, 295)
				: Math.max(viewportH * 0.23, 185)
			: Math.max(viewportH * 0.085, 68);

		const camTopMin = 0.015 * towerH - topReserve;
		const camTopMax = Math.max(camTopMin + 40, ballEndY - 0.865 * viewportH);

		const camBallWorldY = ballStartY + camProgress * (ballEndY - ballStartY);
		const camTarget = camBallWorldY - 0.5 * viewportH;

		const t0 = ballStartY - 0.5 * viewportH;
		const t1 = ballEndY - 0.5 * viewportH;

		const rawSpan = Math.max(1, camTopMax - camTopMin);
		const k = clamp(
			Math.max(rawSpan * 0.16, (camTopMin - t0) * 0.65, (t1 - camTopMax) * 0.65),
			40,
			rawSpan * 0.34
		);

		let camTop = camTarget;
		if (camTarget <= camTopMin + k) {
			const L0 = Math.max(1, camTopMin + k - t0);
			const u = (camTarget - t0) / L0;
			camTop = hermite(u, camTopMin, 0, camTopMin + k, L0);
		} else if (camTarget >= camTopMax - k) {
			const L1 = Math.max(1, t1 - (camTopMax - k));
			const u = (camTarget - (camTopMax - k)) / L1;
			camTop = hermite(u, camTopMax - k, L1, camTopMax, 0);
		}

		const camNorm = clamp((camTop - camTopMin) / rawSpan, 0, 1);

		// 2.5D push-in scale as gaze sweeps down toward the ground
		const camScale = 1 + 0.08 * camNorm * camNorm;

		// Subtle motion intensity during rapid mid-descent
		const motionGlow =
			phase === 'falling' ? Math.sin(clamp(progress, 0, 1) * Math.PI) : 0;

		// Crowd silhouette emerges smoothly during the final ~28% of camera descent
		const crowdAlpha = clamp((camNorm - 0.72) / 0.28, 0, 1);

		const ballWorldY = ballStartY + progress * (ballEndY - ballStartY);
		const originX = towerMetrics.towerLeft + 0.5 * towerW;

		return {
			camTop,
			camNorm,
			camScale,
			motionGlow,
			crowdAlpha,
			ballWorldY,
			originX,
			originY: ballEndY
		};
	});

	function scheduleReset(delayMs = 950) {
		if (!autoReset) return;
		clearTimeout(resetTimer);
		resetTimer = setTimeout(() => {
			if (phase === 'landed') {
				resetBalls(true);
			}
		}, delayMs);
	}

	function cancelPanBack() {
		if (panFrame) {
			cancelAnimationFrame(panFrame);
			panFrame = 0;
		}
	}

	function animateCamBackToTop() {
		cancelPanBack();
		const from = camProgress;
		if (from <= 0.001) {
			camProgress = 0;
			return;
		}
		const panStart = performance.now();
		const panDuration = 540;
		function step(now: number) {
			const t = clamp((now - panStart) / panDuration, 0, 1);
			// Cubic ease-out tilt back up to belfry
			const eased = 1 - (1 - t) ** 3;
			camProgress = from * (1 - eased);
			if (t < 1 && phase === 'idle') {
				panFrame = requestAnimationFrame(step);
			} else {
				camProgress = phase === 'idle' ? 0 : camProgress;
				panFrame = 0;
			}
		}
		panFrame = requestAnimationFrame(step);
	}

	export function triggerStop() {
		stopClock();
	}

	export function triggerReset() {
		resetBalls(false);
	}

	export function triggerDrop() {
		if (phase === 'idle') {
			clearTimeout(resetTimer);
			clearTimeout(fadeTimer);
			cancelAnimationFrame(frame);
			cancelPanBack();
			phase = 'falling';
			progress = 0;
			camProgress = 0;
			clock = 0;
			stoppedAt = null;
			start = performance.now();
			groove = false;
			landedTriggered = false;
			tick();
		}
	}

	function resetBalls(animatePan = false) {
		clearTimeout(resetTimer);
		clearTimeout(fadeTimer);
		cancelAnimationFrame(frame);
		cancelPanBack();
		const wasAtBottom = camProgress > 0.05;
		phase = 'idle';
		progress = 0;
		clock = 0;
		stoppedAt = null;
		groove = true;
		landedTriggered = false;
		if (animatePan && wasAtBottom) {
			animateCamBackToTop();
		} else {
			camProgress = 0;
		}
	}

	function handleHitPointerDown(event?: PointerEvent) {
		if (phase === 'falling' && showStopwatch) {
			event?.stopPropagation();
			if (stoppedAt === null) {
				stopClock();
			} else if (instantDrop) {
				resetBalls(false);
				triggerDrop();
			}
			return;
		}
		if (phase === 'landed') {
			event?.stopPropagation();
			resetBalls(false);
			if (instantDrop) {
				triggerDrop();
			} else {
				hold(event);
			}
			return;
		}
		if (instantDrop) {
			event?.stopPropagation();
			triggerDrop();
			return;
		}
		hold(event);
	}

	function handleStagePointerDown(event: PointerEvent) {
		if (!showStopwatch) return;
		const target = event.target as HTMLElement | null;
		if (
			target?.closest('.rig-console') ||
			target?.closest('.rig-panel') ||
			target?.closest('.forward-btn') ||
			target?.closest('.reset-btn') ||
			target?.closest('a')
		) {
			return;
		}
		if (phase === 'falling' && stoppedAt === null) {
			event.stopPropagation();
			stopClock();
		}
	}

	function handleStagePointerUp(event: PointerEvent) {
		if (phase === 'holding') {
			const target = event.target as HTMLElement | null;
			if (target?.closest('.rig-console') || target?.closest('.rig-panel')) {
				return;
			}
			release();
		}
	}

	function hold(event?: PointerEvent) {
		if (phase !== 'idle') return;
		cancelPanBack();
		camProgress = 0;
		if (event) {
			try {
				(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
			} catch {}
		}
		phase = 'holding';
		groove = false;
	}

	function release() {
		if (phase !== 'holding') return;
		phase = 'falling';
		start = performance.now();
		landedTriggered = false;
		tick();
	}

	function stopClock() {
		if (!showStopwatch || stoppedAt !== null || start === 0) return;
		const elapsed = (performance.now() - start) / 1000;
		if (elapsed < 0.04) return;
		stoppedAt = elapsed;
		onTimed?.(Number(stoppedAt.toFixed(2)));
		if (progress >= 1) {
			phase = 'landed';
			scheduleReset(950);
		}
	}

	function handleKeydown(e: KeyboardEvent) {
		if (!enableKeydown) return;
		if (e.key === ' ' || e.key === 'Enter') {
			if (phase === 'idle') {
				e.preventDefault();
				if (instantDrop) {
					triggerDrop();
				} else {
					hold();
				}
			} else if (phase === 'holding') {
				e.preventDefault();
				release();
			} else if (showStopwatch && stoppedAt === null && start > 0) {
				e.preventDefault();
				stopClock();
			} else if (phase === 'landed') {
				e.preventDefault();
				resetBalls(false);
				if (instantDrop) {
					triggerDrop();
				} else {
					hold();
				}
			}
		}
	}

	function tick() {
		const elapsed = (performance.now() - start) / 1000;
		clock = elapsed;

		if (elapsed < duration) {
			progress = fallProgress(elapsed, duration);
			camProgress = progress;
		} else {
			progress = 1;
			camProgress = 1;
			if (!landedTriggered) {
				landedTriggered = true;
				if (typeof navigator !== 'undefined' && navigator.vibrate) {
					try {
						navigator.vibrate(40);
					} catch {}
				}
				onLanded?.();
			}
		}

		if (!showStopwatch) {
			if (elapsed >= duration) {
				progress = 1;
				camProgress = 1;
				phase = 'landed';
				if (autoReset) {
					scheduleReset(950);
				} else {
					clearTimeout(fadeTimer);
					fadeTimer = setTimeout(() => {
						phase = 'faded';
						groove = true;
						onFaded?.();
					}, 1600);
				}
				return;
			}
		} else {
			if (stoppedAt !== null) {
				if (progress >= 1) {
					phase = 'landed';
					scheduleReset(950);
					return;
				}
			} else {
				const maxWatchTime = Math.max(duration + 1.4, 2.0);
				if (elapsed >= maxWatchTime) {
					phase = 'landed';
					stoppedAt = null;
					onTimed?.(null);
					scheduleReset(950);
					return;
				}
			}
		}

		frame = requestAnimationFrame(tick);
	}
</script>

<svelte:window onkeydown={handleKeydown} />

<div
	class="tower-stage"
	role="presentation"
	class:holding={phase === 'holding'}
	class:falling={phase === 'falling'}
	class:landed={phase === 'landed'}
	class:faded={phase === 'faded'}
	data-balls={balls}
	bind:clientHeight={viewportH}
	bind:clientWidth={viewportW}
	onpointerdown={handleStagePointerDown}
	onpointerup={handleStagePointerUp}
	onpointercancel={handleStagePointerUp}
>
	<!-- Layer 1: Slow Sky Depth Parallax -->
	<div
		class="sky-parallax"
		aria-hidden="true"
		style:transform="translate3d(0, {-camera.camNorm * 44}px, 0)"
	></div>

	<!-- Layer 2: Monumental 2.5D Tower World -->
	<div
		class="tower-world"
		style:transform="translate3d(0, {-camera.camTop}px, 0) scale({camera.camScale})"
		style:transform-origin="{camera.originX}px {camera.originY}px"
	>
		<!-- Horizontal Ground Stone Horizon (aligned to plinth bottom) -->
		<div
			class="ground-plaza"
			aria-hidden="true"
			style:top="{towerMetrics.ballEndY}px"
		></div>

		<div
			class="tower-column"
			style:left="{towerMetrics.towerLeft}px"
			style:width="{towerMetrics.towerW}px"
			style:height="{towerMetrics.towerH}px"
		>
			<img
				class="shaft"
				src="/images/tower-plate.webp"
				alt=""
				style:filter={camera.motionGlow > 0.25
					? `drop-shadow(0 ${Math.round(camera.motionGlow * 6)}px ${Math.round(camera.motionGlow * 4)}px rgba(0, 0, 0, 0.35))`
					: undefined}
			/>

			{#if phase === 'idle' || phase === 'faded'}
				<div class="groove" class:empty={phase === 'faded'}></div>
			{/if}

			<div
				class="hit"
				class:instant={instantDrop}
				role="button"
				tabindex="0"
				aria-label={releaseHint}
				onpointerdown={handleHitPointerDown}
				onpointerup={release}
				onpointercancel={release}
			>
				{#if phase === 'holding' && releaseHint}
					<p class="hint">{releaseHint}</p>
				{/if}
			</div>

			{#if phase === 'idle' && rhythmHint}
				<div class="balcony-rhythm mono" aria-hidden="true">
					{rhythmHint}
				</div>
			{/if}

			{#if phase === 'falling' && showStopwatch && stoppedAt === null}
				<div class="drop-stop-beacon" aria-hidden="true"></div>
			{/if}

			{#if phase !== 'faded'}
				<div
					class="pair"
					class:clickable={showStopwatch && (phase === 'falling' || phase === 'landed')}
					style:top="{camera.ballWorldY}px"
				>
					<div class="ball heavy">
						{#if phase === 'idle'}
							<span class="reticle" aria-hidden="true"></span>
						{/if}
					</div>
					{#if balls === 2}
						<div class="ball light">
							{#if phase === 'idle'}
								<span class="reticle" aria-hidden="true"></span>
							{/if}
						</div>
					{/if}
				</div>
			{/if}

			{#if phase === 'landed'}
				<div
					class="impact-ripple"
					aria-hidden="true"
					style:top="{towerMetrics.ballEndY}px"
				></div>
			{/if}

			{#if phase === 'holding'}
				<div class="guide"></div>
			{/if}
		</div>
	</div>

	<!-- Layer 3: Out-of-Focus 1590s Ground Spectator Silhouettes (emerge near ground) -->
	<div
		class="crowd-silhouette"
		aria-hidden="true"
		style:opacity={camera.crowdAlpha * 0.85}
		style:transform="translate3d(0, {(1 - camera.crowdAlpha) * 28}px, 0)"
	>
		<svg viewBox="0 0 1200 120" preserveAspectRatio="none">
			<path
				d="M0,120 L0,92 Q35,84 55,95 Q75,70 96,74 Q116,78 124,96 Q148,72 172,76 Q196,80 206,98 Q230,66 254,70 Q276,74 288,94 Q320,82 355,96 Q385,68 410,72 Q435,76 446,98 Q480,86 520,100 Q560,72 586,78 Q610,84 624,102 Q665,86 710,98 Q748,74 776,78 Q802,82 818,100 Q855,68 882,72 Q910,76 922,96 Q952,70 980,74 Q1008,78 1020,96 Q1058,74 1088,78 Q1116,82 1132,96 Q1165,84 1200,94 L1200,120 Z"
				fill="#080604"
			/>
		</svg>
	</div>

	{#if showStopwatch && !hideFloatingWatch}
		<div class="watch-dock">
			<button
				class="watch mono"
				class:awake={start > 0 && stoppedAt === null}
				onclick={stopClock}
				aria-label="Stop stopwatch"
			>
				<span class="watch-icon" aria-hidden="true">⏱</span>
				<span class="watch-val">{(stoppedAt ?? (start > 0 ? clock : 0)).toFixed(duration < 1 ? 2 : 1)}s</span>
			</button>
			{#if start > 0 && stopHint && stoppedAt === null}
				<p class="hint stop">{stopHint}</p>
			{/if}
		</div>
	{/if}

	{#if phase === 'faded' && retryLabel}
		<button class="retry mono" onclick={() => resetBalls(true)}>↺ {retryLabel}</button>
	{/if}

	<div class="top-nav-scrim" aria-hidden="true"></div>

	{@render children?.()}
</div>

<style>
	.top-nav-scrim {
		position: fixed;
		top: 0;
		left: 0;
		right: 0;
		height: 5rem;
		pointer-events: none;
		z-index: 6;
		background: linear-gradient(
			to bottom,
			rgba(18, 14, 10, 0.85) 0%,
			rgba(18, 14, 10, 0.35) 55%,
			transparent 100%
		);
	}

	.tower-stage {
		position: fixed;
		inset: 0;
		overflow: hidden;
		z-index: 0;
		pointer-events: auto;
	}

	.sky-parallax {
		position: absolute;
		inset: -60px 0;
		pointer-events: none;
		background:
			radial-gradient(ellipse 65% 42% at 68% 18%, rgba(212, 165, 116, 0.08), transparent 70%),
			radial-gradient(ellipse 40% 30% at 30% 10%, rgba(160, 180, 210, 0.04), transparent 65%);
		will-change: transform;
	}

	.tower-world {
		position: absolute;
		inset: 0;
		pointer-events: none;
		will-change: transform;
	}

	.ground-plaza {
		position: absolute;
		left: -20vw;
		right: -20vw;
		height: 360px;
		pointer-events: none;
		border-top: 1px solid color-mix(in srgb, var(--accent) 26%, transparent);
		background: linear-gradient(
			to bottom,
			rgba(28, 22, 16, 0.72) 0%,
			rgba(14, 11, 8, 0.96) 28%,
			#0a0806 100%
		);
		box-shadow: 0 -1px 18px rgba(212, 165, 116, 0.08);
	}

	.tower-column {
		position: absolute;
		top: 0;
		pointer-events: none;
	}

	.shaft {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		object-fit: contain;
		pointer-events: none;
		user-select: none;
	}

	.hit {
		position: absolute;
		left: 80.8%;
		top: 11.4%;
		width: 5.4rem;
		height: 4.4rem;
		transform: translateX(-50%);
		cursor: grab;
		touch-action: none;
		pointer-events: auto;
		z-index: 30;
	}

	.hit.instant {
		cursor: pointer;
	}

	.holding .hit {
		cursor: grabbing;
	}

	.balcony-rhythm {
		position: absolute;
		left: 80.8%;
		top: 9.4%;
		transform: translateX(-50%);
		background: rgba(16, 12, 8, 0.94);
		border: 1px solid rgba(212, 165, 116, 0.65);
		color: #f7d49e;
		font-size: 0.7rem;
		padding: 0.22rem 0.56rem;
		border-radius: 999px;
		white-space: nowrap;
		pointer-events: none;
		box-shadow: 0 2px 10px rgba(0, 0, 0, 0.6), 0 0 10px rgba(212, 165, 116, 0.3);
		z-index: 25;
		animation: rhythm-bounce 1.4s infinite ease-in-out;
	}

	.balcony-rhythm::after {
		content: '';
		position: absolute;
		bottom: -4px;
		left: 50%;
		transform: translateX(-50%);
		border-left: 4px solid transparent;
		border-right: 4px solid transparent;
		border-top: 4px solid rgba(212, 165, 116, 0.85);
	}

	@keyframes rhythm-bounce {
		0%,
		100% {
			transform: translateX(-50%) translateY(0);
		}
		50% {
			transform: translateX(-50%) translateY(-3px);
		}
	}

	.groove {
		position: absolute;
		left: 80.8%;
		top: 14.05%;
		width: 2.35rem;
		height: 0.26rem;
		transform: translate(-50%, -45%);
		border-radius: 1px;
		background: #16110c;
		box-shadow: inset 0 1px 1px #0009;
		z-index: 1;
		pointer-events: none;
	}

	.groove.empty {
		opacity: 0.55;
	}

	.pair {
		position: absolute;
		left: 80.8%;
		display: flex;
		align-items: flex-end;
		gap: 0.34rem;
		transform: translate(-50%, -100%);
		will-change: top;
		z-index: 3;
		pointer-events: none;
	}

	.pair.clickable {
		pointer-events: auto;
		cursor: pointer;
	}

	.pair.clickable .ball {
		cursor: pointer;
	}

	.landed .pair.clickable .ball:hover {
		filter: brightness(1.2);
		transform: scale(1.06);
		transition: transform 0.15s ease, filter 0.15s ease;
	}

	.holding .pair {
		transform: translate(-50%, calc(-100% - 0.38rem));
	}

	.ball {
		position: relative;
		border-radius: 50%;
		background: radial-gradient(circle at 35% 30%, #e8c89a, #b07a3a 55%, #6a4a28);
		box-shadow: 0 0.25rem 0.55rem rgba(0, 0, 0, 0.65);
	}

	.heavy {
		width: 1.95rem;
		height: 1.95rem;
	}

	.light {
		width: 1.2rem;
		height: 1.2rem;
	}

	.reticle {
		position: absolute;
		inset: -6px;
		border-radius: 50%;
		border: 1px dashed color-mix(in srgb, var(--accent) 75%, transparent);
		pointer-events: none;
		animation: reticle-pulse 2.8s cubic-bezier(0.4, 0, 0.2, 1) infinite;
	}

	@keyframes reticle-pulse {
		0%,
		100% {
			transform: scale(0.95);
			opacity: 0.35;
		}
		50% {
			transform: scale(1.18);
			opacity: 0.85;
		}
	}

	.hit:hover ~ .pair .reticle {
		transform: scale(1.02);
		border: 1.5px solid var(--accent);
		box-shadow: 0 0 10px var(--accent);
		opacity: 1;
		animation: none;
	}

	.guide {
		position: absolute;
		left: 80.8%;
		top: 14.2%;
		height: 82%;
		width: 0;
		border-left: 1px dashed color-mix(in srgb, var(--accent) 65%, transparent);
		transform: translateX(-50%);
		pointer-events: none;
		z-index: 2;
	}

	.hint {
		position: absolute;
		top: -1.8rem;
		left: 50%;
		transform: translateX(-50%);
		white-space: nowrap;
		font-size: 0.82rem;
		color: var(--accent);
		margin: 0;
		text-shadow: 0 1px 6px rgba(0, 0, 0, 0.85);
	}

	.falling .hit {
		pointer-events: auto;
		cursor: pointer;
	}

	.landed .hit {
		pointer-events: none;
	}

	.drop-stop-beacon {
		position: absolute;
		left: 80.8%;
		top: 13.8%;
		width: 2.4rem;
		height: 2.4rem;
		transform: translate(-50%, -50%);
		border-radius: 50%;
		border: 1.5px solid var(--accent);
		box-shadow: 0 0 14px var(--accent);
		pointer-events: none;
		animation: beacon-pulse 0.4s infinite alternate;
		z-index: 3;
	}

	@keyframes beacon-pulse {
		from {
			transform: translate(-50%, -50%) scale(0.85);
			opacity: 0.5;
		}
		to {
			transform: translate(-50%, -50%) scale(1.35);
			opacity: 1;
		}
	}

	.crowd-silhouette {
		position: fixed;
		left: 0;
		right: 0;
		bottom: 0;
		height: 11dvh;
		pointer-events: none;
		z-index: 4;
		filter: blur(1.5px);
		will-change: opacity, transform;
	}

	.crowd-silhouette svg {
		display: block;
		width: 100%;
		height: 100%;
	}

	.watch-dock {
		position: fixed;
		right: 1.5rem;
		bottom: 1.5rem;
		display: flex;
		flex-direction: column;
		align-items: flex-end;
		gap: 0.4rem;
		z-index: 15;
		pointer-events: auto;
	}

	.watch {
		display: inline-flex;
		align-items: center;
		gap: 0.45rem;
		padding: 0.4rem 1rem;
		border-radius: 999px;
		background: rgba(18, 14, 10, 0.88);
		border: 1px solid rgba(212, 165, 116, 0.35);
		color: var(--accent);
		font-size: 0.92rem;
		letter-spacing: 0.04em;
		cursor: pointer;
		backdrop-filter: blur(10px);
		-webkit-backdrop-filter: blur(10px);
		box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
		opacity: 0.65;
		transition: all 0.25s cubic-bezier(0.2, 0.8, 0.2, 1);
		white-space: nowrap;
	}

	.watch-icon {
		font-size: 0.88rem;
		opacity: 0.85;
	}

	.watch-val {
		font-weight: 600;
	}

	.watch.awake {
		opacity: 1;
		border-color: var(--accent);
		background: rgba(212, 165, 116, 0.2);
		box-shadow: 0 0 16px color-mix(in srgb, var(--accent) 50%, transparent);
		transform: scale(1.04);
	}

	.watch:hover {
		opacity: 1;
		border-color: var(--accent);
		background: rgba(212, 165, 116, 0.24);
		box-shadow: 0 6px 20px rgba(0, 0, 0, 0.6);
	}

	.hint.stop {
		position: static;
		transform: none;
		font-size: 0.76rem;
		color: var(--accent);
		white-space: nowrap;
		margin: 0;
		opacity: 0.92;
		letter-spacing: 0.02em;
	}

	.retry {
		position: fixed;
		bottom: 1.5rem;
		right: max(1.5rem, 6vw);
		font-size: 0.78rem;
		color: var(--text-dim);
		background: rgba(18, 14, 10, 0.72);
		border: 1px solid rgba(212, 165, 116, 0.25);
		padding: 0.35rem 0.8rem;
		border-radius: 999px;
		backdrop-filter: blur(8px);
		-webkit-backdrop-filter: blur(8px);
		cursor: pointer;
		opacity: 0.75;
		transition: all 0.2s ease;
		z-index: 15;
		pointer-events: auto;
	}

	.retry:hover {
		opacity: 1;
		color: var(--accent);
		border-color: rgba(212, 165, 116, 0.6);
	}

	.impact-ripple {
		position: absolute;
		left: 80.8%;
		width: 6.4rem;
		height: 2rem;
		transform: translate(-50%, -50%);
		border-radius: 50%;
		border: 1.8px solid var(--accent);
		box-shadow:
			0 0 22px color-mix(in srgb, var(--accent) 78%, transparent),
			inset 0 0 10px color-mix(in srgb, var(--accent) 42%, transparent);
		pointer-events: none;
		animation: impact-ring 0.75s cubic-bezier(0.12, 0.8, 0.2, 1) forwards;
		z-index: 2;
	}

	.impact-ripple::after {
		content: '';
		position: absolute;
		inset: -0.22rem;
		border-radius: 50%;
		border: 1.2px solid color-mix(in srgb, var(--accent) 85%, white);
		box-shadow: 0 0 14px color-mix(in srgb, var(--accent) 60%, transparent);
		animation: impact-ring-echo 0.9s cubic-bezier(0.08, 0.75, 0.22, 1) 0.12s forwards;
		opacity: 0;
	}

	@keyframes impact-ring {
		0% {
			transform: translate(-50%, -50%) scale(0.2);
			opacity: 1;
		}
		50% {
			opacity: 0.75;
		}
		100% {
			transform: translate(-50%, -50%) scale(1.9);
			opacity: 0;
		}
	}

	@keyframes impact-ring-echo {
		0% {
			transform: scale(0.3);
			opacity: 0.9;
		}
		60% {
			opacity: 0.55;
		}
		100% {
			transform: scale(2.4);
			opacity: 0;
		}
	}

	@media (max-width: 900px) {
		.heavy {
			width: 1.45rem;
			height: 1.45rem;
		}

		.light {
			width: 0.9rem;
			height: 0.9rem;
		}

		.groove {
			width: 1.75rem;
		}

		.retry {
			bottom: 1.1rem;
			right: 1.1rem;
		}
	}
</style>
