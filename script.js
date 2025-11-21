(() => {
	// Elements
	const canvas = document.getElementById('previewCanvas');
	const ctx = canvas.getContext('2d');

	const aperture = document.getElementById('aperture');
	const tempsPose = document.getElementById('tempsPose');
	const iso = document.getElementById('iso');

	const apertureLabel = document.getElementById('apertureLabel');
	const tempsPoseLabel = document.getElementById('tempsPoseLabel');
	const isoLabel = document.getElementById('isoLabel');

	let tripodAlertShown = false;

	const resetBtn = document.getElementById('resetBtn');
	const dofReadout = document.getElementById('dofReadout');
	const exposureReadout = document.getElementById('exposureReadout');
	const grainReadout = document.getElementById('grainReadout');

	// Canvas schéma diaphragme
	const apertureCanvas = document.getElementById('apertureCanvas');
	const apertureCtx = apertureCanvas ? apertureCanvas.getContext('2d') : null;

	// --- Config ----
	// Stops (indexés)
	const APERTURE_STOPS = [1.4, 2, 2.8, 4, 5.6, 8, 11, 16]; // 0..7
	const SHUTTER_STOPS = [
		1/4000, 1/2000, 1/1000, 1/500, 1/250, 1/125, 1/60,
		1/30, 1/15, 1/8, 1/4, 1/2, 1
	]; // 0..12
	const ISO_STOPS = [100, 200, 400, 800, 1600, 3200, 6400]; // 0..6

	// Référence expo pour 1.00×
	const BASE_APERTURE = 5.6;
	const BASE_SHUTTER = 1/60;
	const BASE_ISO = 100;

	// DOF: flou de base à f/1.4 (réduira lorsque N augmente)
	const FOREGROUND_BASE_BLUR = 18; // px max à f/1.4 (avant-plan)
	const BACKGROUND_BASE_BLUR = 14; // px max à f/1.4 (arrière-plan)
	const BLUR_EXP = 1.2; // influence de l'ouverture sur la DOF
	const DEPTH_BY_LAYER = { 1: -1.0, 2: -0.65, 3: -0.3, 4: 0.0, 5: 0.3, 6: 0.65, 7: 1.0 }; // -1 proche AV → 0 focus → 1 loin AR

	// LAYERS (7 images)
	const LAYER_PATHS = [
		'assets/layers/layer1.png',
		'assets/layers/layer2.png',
		'assets/layers/layer3.png',
		'assets/layers/layer4.png', // focus
		'assets/layers/layer5.png',
		'assets/layers/layer6.png',
		'assets/layers/layer7.png'
	];
	let layerSources = new Array(7).fill(null); // Image ou Canvas placeholder
	let allLayersReady = false;

	// Offscreen pour bruit
	let noiseCanvas, noiseCtx;

	// Chargement des 7 images avec fallback placeholders
	function createPlaceholder(index, w = 1600, h = 900) {
		const c = document.createElement('canvas');
		c.width = w;
		c.height = h;
		const g = c.getContext('2d');
		// fond dégradé distinct par plan
		const grad = g.createLinearGradient(0, 0, w, h);
		const palette = [
			['#ffb3ba','#ffdfba'],
			['#bae1ff','#baffc9'],
			['#ffffba','#ffd6a5'],
			['#e0e0ff','#d5f0ff'],
			['#c9f0c5','#b0e0a8'],
			['#fcd7ff','#ffd7ef'],
			['#cbe4ff','#e0f0ff']
		];
		const colors = palette[(index-1) % palette.length];
		grad.addColorStop(0, colors[0]);
		grad.addColorStop(1, colors[1]);
		g.fillStyle = grad;
		g.fillRect(0, 0, w, h);
		// label
		const labels = [
			'Avant plan 1', 'Avant plan 2', 'Avant plan 3',
			'Plan net (4)', 'Arrière plan 1', 'Arrière plan 2', 'Arrière plan 3'
		];
		g.fillStyle = '#111a';
		g.fillRect(0, h - 80, w, 80);
		g.fillStyle = 'white';
		g.font = 'bold 40px system-ui';
		g.textAlign = 'center';
		g.textBaseline = 'middle';
		g.fillText(`${labels[index-1]} — layer${index}.png`, w/2, h - 40);
		return c;
	}
	function loadImage(path) {
		return new Promise((resolve, reject) => {
			const img = new Image();
			img.onload = () => resolve(img);
			img.onerror = reject;
			img.src = path;
		});
	}
	async function loadLayers() {
		const results = await Promise.allSettled(LAYER_PATHS.map(loadImage));
		results.forEach((res, i) => {
			if (res.status === 'fulfilled') {
				layerSources[i] = res.value;
			} else {
				layerSources[i] = createPlaceholder(i + 1);
			}
		});
		allLayersReady = true;
	}

	function resizeCanvas() {
		const container = canvas.parentElement;
		const containerWidth = container.clientWidth;
		const aspect = 16 / 9;
		const computedWidth = containerWidth;
		const computedHeight = Math.round(computedWidth / aspect);
		canvas.width = computedWidth;
		canvas.height = computedHeight;
	}

	// Mapping helpers
	function getApertureFromIndex(index) {
		const i = Math.min(Math.max(parseInt(index, 10), 0), APERTURE_STOPS.length - 1);
		return APERTURE_STOPS[i];
	}
	function getShutterSecondsFromIndex(index) {
		const i = Math.min(Math.max(parseInt(index, 10), 0), SHUTTER_STOPS.length - 1);
		return SHUTTER_STOPS[i];
	}
	function getIsoFromIndex(index) {
		const i = Math.min(Math.max(parseInt(index, 10), 0), ISO_STOPS.length - 1);
		return ISO_STOPS[i];
	}
	function formatAperture(n) {
		return `f/${n}`;
	}
	function formatShutter(sec) {
		if (sec >= 1) return `${sec.toFixed(0)} s`;
		const denom = Math.round(1 / sec);
		return `1/${denom} s`;
	}
	function formatIso(v) { return `ISO ${v}`; }

	// Exposition: on calcule l'EV physique relatif, puis on compresse pour l'affichage
	function getExposureEV(n, t, isoVal) {
		// EV relatif = log2(t/BASE_T) + log2((BASE_N^2)/(n^2)) + log2(ISO/BASE_ISO)
		const evT = Math.log2(t / BASE_SHUTTER);
		const evN = Math.log2((BASE_APERTURE * BASE_APERTURE) / (n * n));
		const evISO = Math.log2(isoVal / BASE_ISO);
		return evT + evN + evISO;
	}
	function getEVParts(n, t, isoVal) {
		return {
			evT: Math.log2(t / BASE_SHUTTER),
			evN: Math.log2((BASE_APERTURE * BASE_APERTURE) / (n * n)),
			evISO: Math.log2(isoVal / BASE_ISO)
		};
	}
	function computeDisplayBrightness(n, t, isoVal) {
		// Amplifie légèrement l'effet du diaphragme sur la luminosité ressentie
		const { evT, evN, evISO } = getEVParts(n, t, isoVal);
		const apertureWeight = 1.25; // plus de variation sur ouverture (demande utilisateur)
		const evDisplay = evT + evISO + evN * apertureWeight;
		const sensitivity = 0.58; // un peu plus réactif qu'avant
		const linear = Math.pow(2, evDisplay * sensitivity);
		const k = 0.35; // tone mapping doux
		const mapped = linear / (1 + k * Math.max(0, linear - 1));
		return Math.max(0.6, Math.min(mapped, 1.9));
	}
	function smoothstep(edge0, edge1, x) {
		const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
		return t * t * (3 - 2 * t);
	}
	function blurForLayer(n, layerIndex1Based) {
		// Blur progressif et lissé par profondeur continue
		// À f/16 (valeur max de la liste), tout doit être net
		const maxN = APERTURE_STOPS[APERTURE_STOPS.length - 1];
		if (Math.abs(n - maxN) < 1e-6) return 0;

		const depth = DEPTH_BY_LAYER[layerIndex1Based] ?? 0;
		const absDepth = Math.abs(depth);
		const minN = APERTURE_STOPS[0];
		const apertureFactor = Math.pow(minN / n, BLUR_EXP); // 1 à f/1.4, ↓ en fermant
		const baseMax = depth < 0 ? FOREGROUND_BASE_BLUR : BACKGROUND_BASE_BLUR;
		// courbe plus douce près du plan net, croissance plus marquée en s'éloignant
		const intensity = Math.pow(smoothstep(0, 1, absDepth), 1.6);
		return baseMax * apertureFactor * intensity;
	}
	function describeDof(n) {
		if (n <= 2.8) return 'faible';
		if (n <= 5.6) return 'moyenne';
		return 'élevée';
	}
	function describeGrain(isoVal) {
		if (isoVal <= 400) return 'léger';
		if (isoVal <= 1600) return 'moyen';
		return 'fort';
	}

	function updateLabels() {
		const n = getApertureFromIndex(aperture.value);
		const t = getShutterSecondsFromIndex(tempsPose.value);
		const isoVal = getIsoFromIndex(iso.value);
		const ev = getExposureEV(n, t, isoVal); // EV réel (affiché)
		const disp = computeDisplayBrightness(n, t, isoVal); // luminosité affichée (pondérée ouverture)

		apertureLabel.textContent = formatAperture(n);
		tempsPoseLabel.textContent = formatShutter(t);
		isoLabel.textContent = formatIso(isoVal);

		dofReadout.textContent = describeDof(n);
		exposureReadout.textContent = `${disp.toFixed(2)}× (EV ${ev >= 0 ? '+' : ''}${ev.toFixed(1)})`;
		grainReadout.textContent = describeGrain(isoVal);

		// Schéma iris
		drawApertureDiagram(n);
	}

	function resetControls() {
		aperture.value = 4; // f/5.6
		tempsPose.value = 6; // 1/60 s
		iso.value = 0; // ISO 100
		updateLabels();
	}

	// Dessin schéma diaphragme
	function drawApertureDiagram(n) {
		if (!apertureCtx) return;
		const w = apertureCanvas.width;
		const h = apertureCanvas.height;
		const cx = w / 2, cy = h / 2;
		const R = Math.min(w, h) * 0.48;
		apertureCtx.clearRect(0, 0, w, h);

		// fond lentille
		const grad = apertureCtx.createRadialGradient(cx, cy, R * 0.2, cx, cy, R);
		grad.addColorStop(0, '#1a1f2b');
		grad.addColorStop(1, '#0b0e14');
		apertureCtx.fillStyle = grad;
		apertureCtx.beginPath();
		apertureCtx.arc(cx, cy, R, 0, Math.PI * 2);
		apertureCtx.fill();

		// ouverture en fonction de n (plus n grand => plus petit trou)
		const minN = APERTURE_STOPS[0];
		const maxN = APERTURE_STOPS[APERTURE_STOPS.length - 1];
		const t = Math.max(0, Math.min(1, (n - minN) / (maxN - minN))); // 0 à 1
		const open = 0.85 - 0.7 * t; // rayon relatif du trou
		const rOpen = R * Math.max(0.12, Math.min(0.9, open));

		// iris/blades décoratifs
		const blades = 6;
		apertureCtx.save();
		apertureCtx.translate(cx, cy);
		apertureCtx.rotate(-Math.PI / 12);
		for (let i = 0; i < blades; i++) {
			const angle = (i / blades) * Math.PI * 2;
			apertureCtx.save();
			apertureCtx.rotate(angle);
			apertureCtx.fillStyle = '#2a3144';
			const wBlade = Math.max(R * 0.08, R * (0.16 - t * 0.08));
			apertureCtx.beginPath();
			apertureCtx.moveTo(rOpen, -wBlade);
			apertureCtx.lineTo(R, -wBlade * 0.6);
			apertureCtx.lineTo(R, wBlade * 0.6);
			apertureCtx.lineTo(rOpen, wBlade);
			apertureCtx.closePath();
			apertureCtx.fill();
			apertureCtx.restore();
		}
		apertureCtx.restore();

		// trou central (perforation)
		apertureCtx.globalCompositeOperation = 'destination-out';
		apertureCtx.beginPath();
		apertureCtx.arc(cx, cy, rOpen, 0, Math.PI * 2);
		apertureCtx.fill();
		apertureCtx.globalCompositeOperation = 'source-over';

		// liseré
		apertureCtx.strokeStyle = '#0008';
		apertureCtx.lineWidth = 2;
		apertureCtx.beginPath();
		apertureCtx.arc(cx, cy, R, 0, Math.PI * 2);
		apertureCtx.stroke();
	}

	// bruit/grain
	function drawNoiseOverlay(alpha) {
		const w = noiseCanvas.width;
		const h = noiseCanvas.height;
		const img = noiseCtx.createImageData(w, h);
		for (let i = 0; i < img.data.length; i += 4) {
			const v = (Math.random() * 255) | 0;
			img.data[i] = v;
			img.data[i + 1] = v;
			img.data[i + 2] = v;
			img.data[i + 3] = 255;
		}
		noiseCtx.putImageData(img, 0, 0);
		// dessine sur le canvas principal
		const prevAlpha = ctx.globalAlpha;
		const prevSmoothing = ctx.imageSmoothingEnabled;
		ctx.imageSmoothingEnabled = false;
		ctx.globalAlpha = alpha;
		ctx.drawImage(noiseCanvas, 0, 0, canvas.width, canvas.height);
		ctx.globalAlpha = prevAlpha;
		ctx.imageSmoothingEnabled = prevSmoothing;
	}
	function noiseAlphaFromIso(isoVal) {
		// courbe douce: ~0 à 100, jusqu'à ~0.35 à 6400
		const t = Math.max(0, Math.min(1, (isoVal - 100) / (6400 - 100)));
		return 0.35 * Math.pow(t, 0.6);
	}

	// Rendu principal
	function render() {
		if (canvas.width === 0 || !allLayersReady) {
			requestAnimationFrame(render);
			return;
		}
		const n = getApertureFromIndex(aperture.value);
		const t = getShutterSecondsFromIndex(tempsPose.value);
		const isoVal = getIsoFromIndex(iso.value);
		const gain = computeDisplayBrightness(n, t, isoVal);

		// efface
		ctx.clearRect(0, 0, canvas.width, canvas.height);

		// Dessine de l'arrière (7) vers l'avant (1) pour respecter la superposition
		for (let li = 7; li >= 1; li--) {
			const src = layerSources[li - 1];
			const blurPx = blurForLayer(n, li);
			ctx.filter = `brightness(${gain}) ${blurPx > 0 ? `blur(${blurPx}px)` : ''} contrast(1.05) saturate(1.02)`.trim();
			// mise à l'échelle plein cadre; si vos PNG ont de la transparence, les superpositions se feront naturellement
			ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
		}
		ctx.filter = 'none';

		// grain ISO
		const grainAlpha = noiseAlphaFromIso(isoVal);
		if (grainAlpha > 0.005) {
			drawNoiseOverlay(grainAlpha);
		}

		requestAnimationFrame(render);
	}

	// Events
	window.addEventListener('resize', resizeCanvas);
	[aperture, tempsPose, iso].forEach(el => el.addEventListener('input', updateLabels));
	resetBtn.addEventListener('click', resetControls);
	// Alerte trépied à partir de 1/60 s
	tempsPose.addEventListener('input', () => {
		const t = getShutterSecondsFromIndex(tempsPose.value);
		if (!tripodAlertShown && t >= BASE_SHUTTER) {
			tripodAlertShown = true;
			alert("À partir de 1/60 s, l'usage d'un trépied est obligatoire.");
		}
	});

	// Init
	resizeCanvas();
	// bruit offscreen
	noiseCanvas = document.createElement('canvas');
	noiseCanvas.width = 256;
	noiseCanvas.height = 256;
	noiseCtx = noiseCanvas.getContext('2d', { willReadFrequently: true });
	// charge images
	loadLayers();
	resetControls();
	updateLabels();
	render();
})(); 


