import {
	ComponentSymbol,
	CtikzsetStatement,
	DiagnosticsCollector,
	DrawStatement,
	ImportResult,
	MainController,
	NodeStatement,
	TikzCoordinate,
	TikzDocument,
	TikzOption,
	TikzOptionList,
	TikzPathConnector,
	TikzPathElement,
	TikzStatement,
	parseTikz,
} from "../internal"
import type { ComponentSaveObject } from "../internal"
import { expandMacros } from "./macroExpander"

/**
 * Stage 6/7 - translate a parsed {@link TikzDocument} into Designer
 * {@link ComponentSaveObject}s. The output plugs straight into `applyImportResult`, which hands
 * each entry to `CircuitComponent.fromJson`.
 *
 * The translation is deliberately best-effort:
 *  • Anything we can't map lands in diagnostics (warning for "skipped", info for "approximated").
 *  • We never throw - a surprising construct is always better to flag and skip than to abort.
 *  • Diagnostics carry the original line/column so the Import Report modal can point at the
 *    offending source.
 *
 * The transformer isn't a full CircuiTikZ compiler. It's a pragmatic importer whose target is
 * CircuiTikZ output produced by Designer, and hand-written CircuiTikZ that stays within the set
 * of primitives Designer itself can produce. Things it understands:
 *
 *   • `\draw (a,b) to[R=1] (c,d);`             → PathSymbolComponent
 *   • `\draw (a,b) -- (c,d);` / `-|` / `|-`    → WireComponent(s)
 *   • `\draw (a,b) -- (c,d) -- (e,f);`         → multi-segment WireComponent
 *   • `\node[nmos] (M1) at (x,y) {};`          → NodeSymbolComponent
 *   • `\node (n1) at (x,y) {text};`            → RectangleComponent with text
 *   • Named references `(R1)` / `(R1.north)`   → resolved against earlier coordinates
 *   • `\coordinate (p) at (x,y);`              → adds a named point (no component)
 *   • `\ctikzset{...}` and picture options     → styles (european resistors, voltage dir, ...)
 *   • `scale` / `shift` / `rotate`, `scope`     → applied to coordinates (and shapes with `transform shape`)
 *   • `\newcommand` / `\def` macros            → expanded first (see macroExpander.ts)
 *
 * Things it doesn't handle (and why):
 *   • Arbitrary Bezier curves / `plot` / `arc`  - Designer has no equivalent primitive.
 *   • `pic`, `rectangle`, `circle` filled shapes - partial support via shape detection below.
 */
export function transformTikz(sourceText: string): ImportResult {
	// Expand \newcommand / \def macros first. Line numbers are preserved, so diagnostics (which
	// show the expanded line) still point at the right line of what the user pasted.
	const expansion = expandMacros(sourceText)
	const collector = new DiagnosticsCollector(expansion.text)
	if (expansion.used.length > 0) {
		collector.info(
			`Expanded ${expansion.used.length} macro${expansion.used.length === 1 ? "" : "s"}: ${expansion.used.map((m) => "\\" + m).join(", ")}.`,
			{ line: expansion.definitions[0]?.line ?? 1, column: 1, code: "macro-expanded" }
		)
	}
	for (const p of expansion.problems) {
		collector.warning(p.message, { line: p.line, column: p.column, code: "macro-problem" })
	}
	const doc = parseTikz(expansion.text, collector)
	const ctx = new TransformContext(collector)

	const components: ComponentSaveObject[] = []
	for (const stmt of doc.statements) {
		try {
			const produced = transformStatement(stmt, ctx)
			if (produced && produced.length > 0) components.push(...produced)
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err)
			collector.error("Internal error while converting a statement - skipping it.", {
				line: stmt.line,
				column: stmt.column,
				code: "transform-internal",
				suggestion: "Raw message: " + msg,
			})
		}
	}

	// If we parsed something but produced nothing, and there are no errors yet, that's a notable
	// silent failure - surface it so the user isn't left staring at an empty canvas wondering why.
	if (components.length === 0 && doc.statements.length > 0 && !collector.hasErrors()) {
		collector.warning("The CircuiTikZ code parsed cleanly but didn't produce any components I could render.", {
			code: "transform-empty",
			suggestion:
				"Check that the file contains \\draw / \\node statements at the top level. Lines hidden inside a \\begin{tikzpicture} are fine - just make sure they use recognised components.",
		})
	}

	const hasErrors = collector.hasErrors()
	const settings = ctx.designerSettings()
	return {
		format: "tikz",
		success: components.length > 0 && !hasErrors ? true : components.length > 0,
		components,
		diagnostics: collector.all(),
		sourceText,
		// Only set when the source chose any: applying them replaces the Designer's settings.
		...(settings ? { tikzSettings: settings } : {}),
	}
}

// ===================================================================================== //
// Transform context: symbol lookup, named-point table, diagnostics
// ===================================================================================== //

/**
 * CircuiTikZ short-form aliases. In CircuiTikZ itself, `to[R=1k]` expands into the currently
 * configured resistor symbol (american or european depending on `\ctikzset{resistors/style=...}`).
 * The Designer's symbol library stores the expanded names (`"american resistor"`, …) so we need
 * this map to resolve the short form.
 *
 * Each entry lists candidate long-names in preference order - if the first isn't available (some
 * bundles ship only one style), the next is tried. Lowercase keys; lookup lowercases the input.
 */
/** Lowercase CircuiTikZ annotation keys that must not resolve through the alias table. */
const ANNOTATION_KEYS = new Set<string>(["l", "v", "i"])

export const CIRCUITIKZ_ALIASES: Record<string, string[]> = {
	// Passives
	r: ["american resistor", "european resistor", "generic"],
	vr: ["american potentiometer", "european potentiometer", "american resistor"],
	l: ["american inductor", "cute inductor", "european inductor"],
	vl: ["american inductor", "cute inductor"],
	c: ["capacitor"],
	vc: ["capacitor"],
	// Diodes
	d: ["empty diode", "full diode", "empty led", "full led"],
	led: ["empty led", "full led"],
	zd: ["empty Zener diode", "full Zener diode"],
	zzd: ["empty ZZener diode", "full ZZener diode"],
	sd: ["empty Schottky diode", "full Schottky diode"],
	td: ["empty tunnel diode", "full tunnel diode"],
	pd: ["empty photodiode", "full photodiode"],
	tvsd: ["empty TVS diode", "full TVS diode"],
	sr: ["empty Shockley diode", "full Shockley diode"],
	// Sources
	v: ["american voltage source", "european voltage source", "battery"],
	i: ["american current source", "european current source"],
	sv: ["sinusoidal voltage source", "american voltage source"],
	si: ["sinusoidal current source", "american current source"],
	iv: ["american voltage source"],
	// Meters
	ammeter: ["ammeter"],
	voltmeter: ["voltmeter"],
	ohmmeter: ["rmeter"],
	// Switches / misc
	sw: ["cute switch", "switch"],
	short: [], // `to[short]` means "just a wire" - empty candidate list so we fall through to wire.
	battery: ["battery"],
	battery1: ["battery1"],
	battery2: ["battery2"],
	lamp: ["lamp"],
	bulb: ["lamp"],
	ground: ["ground"],
}

class TransformContext {
	/** `MainController.instance.symbols` snapshot - captured once per import for speed. */
	private readonly symbols: ComponentSymbol[]
	/**
	 * Index from tikzName (both the canonical version and the dash-separated variant seen in
	 * CircuiTikZ) to the ComponentSymbol.
	 */
	private readonly symbolsByTikzName: Map<string, ComponentSymbol> = new Map()
	/** Resolved named points (`\coordinate (p) at (0,0)` or `\node (M1) at (...)`). */
	private readonly namedPoints: Map<string, { x: number; y: number }> = new Map()
	/**
	 * Anchors of named nodes, in absolute Designer pixels: the symbol's pins (`out`, `-`, `B`,
	 * `pin 15`, ...) plus the compass anchors of its bounding box (`north`, `south west`, ...).
	 */
	private readonly namedAnchors: Map<string, Map<string, { x: number; y: number }>> = new Map()

	constructor(public readonly collector: DiagnosticsCollector) {
		this.symbols = MainController.instance?.symbols ?? []
		for (const s of this.symbols) {
			if (s.tikzName) {
				this.symbolsByTikzName.set(s.tikzName, s)
				// Some CircuiTikZ authors write "american-resistor" for "american resistor" when
				// dashes are stripped from spaces - accept both.
				this.symbolsByTikzName.set(s.tikzName.replace(/\s+/g, "-"), s)
				// Lowercase variant so case-insensitive lookup works for all symbols.
				this.symbolsByTikzName.set(s.tikzName.toLowerCase(), s)
			}
		}
	}

	findSymbol(name: string): ComponentSymbol | undefined {
		// 1. Direct match (canonical, dash-to-space, or lowercased form).
		const direct =
			this.symbolsByTikzName.get(name) ??
			this.symbolsByTikzName.get(name.replace(/-/g, " ")) ??
			this.symbolsByTikzName.get(name.toLowerCase())
		if (direct) return direct
		// 2. CircuiTikZ short-form aliases (R, V, L, C, D, ...). Try each candidate long-name in
		// preference order until one resolves. CircuiTikZ keys are case-sensitive: lowercase
		// `l`, `v` and `i` are the label, voltage and current annotations, never a component.
		if (ANNOTATION_KEYS.has(name)) return undefined
		let aliases = CIRCUITIKZ_ALIASES[name.toLowerCase()]
		if (aliases) {
			// A global style (\ctikzset{resistor=european}, \begin{circuitikz}[european], ...) moves
			// the candidates of that style to the front.
			const pref = this.preferredStyle(name)
			if (pref) aliases = [...aliases].sort((a, b) => Number(b.startsWith(pref + " ")) - Number(a.startsWith(pref + " ")))
			for (const candidate of aliases) {
				const hit = this.symbolsByTikzName.get(candidate) ?? this.symbolsByTikzName.get(candidate.toLowerCase())
				if (hit) return hit
			}
		}
		return undefined
	}

	rememberPoint(name: string, point: { x: number; y: number }): void {
		this.namedPoints.set(name, point)
	}

	lookupPoint(name: string): { x: number; y: number } | undefined {
		return this.namedPoints.get(name)
	}

	/**
	 * Remember the anchors of a named node symbol placed at `pos` with `rotationDeg` (TikZ sense,
	 * counter-clockwise). Pins come from the symbol's default variant, which is the one the import
	 * places. The maths mirrors NodeComponent.getTransformMatrix: pin offsets are relative to the
	 * variant's reference point and rotate by -rotationDeg in the y-down pixel frame.
	 */
	rememberSymbolAnchors(
		name: string,
		pos: { x: number; y: number },
		symbol: ComponentSymbol,
		rotationDeg = 0,
		scale = 1
	): void {
		const offsets = symbolAnchorOffsets(symbol, rotationDeg, scale)
		if (!offsets) return
		const anchors = new Map<string, { x: number; y: number }>()
		for (const [key, o] of offsets) anchors.set(key, { x: pos.x + o.x, y: pos.y + o.y })
		this.namedAnchors.set(name, anchors)
	}

	// ------------- Transformations (scale, shift, rotate, x/y units) ---------------------- //

	/**
	 * Current coordinate transformation, innermost last. Each entry maps TikZ canvas coordinates
	 * (px, y up) to the picture's: environment options, then each enclosing scope, then the
	 * statement's own options. `transformShape` says whether symbols are scaled/rotated too.
	 */
	private readonly transformStack: { m: Affine; transformShape: boolean }[] = [
		{ m: IDENTITY, transformShape: false },
	]

	/**
	 * Push the transformations in `entries` (applied left to right, as TikZ does). Returns the
	 * option keys it used so callers can keep them out of "not imported" reports. Always pair
	 * with {@link popTransform}.
	 */
	pushTransform(
		entries: TikzOption[] | undefined,
		where: { line: number; column: number },
		opts: { rotate: boolean; scale: boolean } = { rotate: true, scale: true }
	): Set<string> {
		const top = this.transformStack[this.transformStack.length - 1]
		let m = top.m
		let transformShape = top.transformShape
		const used = new Set<string>()
		for (const e of entries ?? []) {
			const key = e.key.trim()
			const value = e.value?.trim()
			let t: Affine | undefined
			if (key === "transform shape") {
				transformShape = true
				used.add(key)
				continue
			}
			if (key === "transform canvas") {
				this.collector.info("'transform canvas' isn't supported - its transformations were ignored.", {
					...where,
					code: "transform-canvas",
				})
				used.add(key)
				continue
			}
			if (!value) continue
			if (opts.scale && (key === "scale" || key === "xscale" || key === "yscale")) {
				const s = parseFloat(value)
				if (!Number.isFinite(s)) continue
				t = key === "scale" ? scaleAffine(s, s) : key === "xscale" ? scaleAffine(s, 1) : scaleAffine(1, s)
			} else if (opts.scale && (key === "x" || key === "y")) {
				// `x=5mm` sets the length of the x unit vector (the default is 1cm).
				const px = dimensionToPx(value, "cm")
				if (px === undefined) continue
				const s = px / CM_TO_PX
				t = key === "x" ? scaleAffine(s, 1) : scaleAffine(1, s)
			} else if (key === "xshift" || key === "yshift") {
				const px = dimensionToPx(value, "pt")
				if (px === undefined) continue
				t = key === "xshift" ? translateAffine(px, 0) : translateAffine(0, px)
			} else if (key === "shift") {
				const v = parseShiftVector(value)
				if (!v) {
					this.collector.info(`Couldn't read shift=${value} - only shift={(x,y)} is supported here.`, {
						...where,
						code: "transform-shift",
					})
					used.add(key)
					continue
				}
				t = translateAffine(v.x, v.y)
			} else if (opts.rotate && key === "rotate") {
				const deg = parseFloat(value)
				if (!Number.isFinite(deg)) continue
				t = rotateAffine(deg)
			} else {
				continue
			}
			m = composeAffine(m, t)
			used.add(key)
		}
		this.transformStack.push({ m, transformShape })
		return used
	}

	popTransform(): void {
		if (this.transformStack.length > 1) this.transformStack.pop()
	}

	/** Map a TikZ canvas point (px, y up) through the current transformation into Designer px (y down). */
	toDesigner(x: number, yUp: number): { x: number; y: number } {
		const p = applyAffine(this.currentTransform(), x, yUp)
		return { x: p.x, y: -p.y }
	}

	/** Like {@link toDesigner} for a displacement (`++(1,0)`): no translation. */
	vectorToDesigner(dx: number, dyUp: number): { x: number; y: number } {
		const m = this.currentTransform()
		return { x: m.a * dx + m.c * dyUp, y: -(m.b * dx + m.d * dyUp) }
	}

	/** Uniform scale and rotation (TikZ degrees) that `transform shape` passes on to symbols. */
	shapeTransform(): { scale: number; rotation: number } {
		const top = this.transformStack[this.transformStack.length - 1]
		if (!top.transformShape) return { scale: 1, rotation: 0 }
		const m = top.m
		return { scale: Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)), rotation: (Math.atan2(m.b, m.a) * 180) / Math.PI }
	}

	private currentTransform(): Affine {
		return this.transformStack[this.transformStack.length - 1].m
	}

	// ------------- Global CircuiTikZ style settings ---------------------------------------- //

	/** Symbol style chosen with \ctikzset or environment options, e.g. european resistors. */
	private readonly stylePrefs: Partial<Record<StyleFamily, string>> = {}
	/** Designer environment settings (voltage style, direction convention, label alignment). */
	private readonly settings: Partial<Record<"voltages" | "voltageConvention" | "labelOrientation", string>> = {}

	/**
	 * Apply one global setting (`european`, `resistor=american`, `voltage dir=RP`, ...). Returns a
	 * short description of what it changed, or undefined when it isn't a setting I know.
	 */
	applyGlobalOption(key: string, value: string | undefined): string | undefined {
		const k = key.trim().toLowerCase()
		const v = value?.trim().toLowerCase()
		const style = (family: StyleFamily, s: string) => {
			this.stylePrefs[family] = s
			return `${s} ${family}s`
		}
		// Presets set several families at once, as CircuiTikZ's own styles do.
		if (!v && (k === "american" || k === "european")) {
			style("resistor", k)
			style("inductor", k)
			style("voltage source", k)
			style("current source", k)
			this.settings.voltages = k
			return `${k} style (resistors, inductors, sources, voltages)`
		}
		// `american resistors`, `cute inductors`, `full diodes`, `european voltages`, ...
		const plural = !v ? /^(american|european|cute|full|empty|straight|raised)\s+(resistors|inductors|diodes|voltages|currents)$/.exec(k) : null
		if (plural) {
			const [, s, what] = plural
			if (what === "resistors" && (s === "american" || s === "european")) return style("resistor", s)
			if (what === "inductors" && (s === "american" || s === "european" || s === "cute")) return style("inductor", s)
			if (what === "diodes" && (s === "full" || s === "empty")) return style("diode", s)
			if (what === "voltages") {
				if (s === "american" || s === "european") style("voltage source", s)
				if (s === "american" || s === "european" || s === "straight" || s === "raised") {
					this.settings.voltages = s
					return `${s} voltages`
				}
			}
			if (what === "currents" && (s === "american" || s === "european")) return style("current source", s)
			return undefined
		}
		if (!v) return undefined
		const family = (
			{
				resistor: "resistor",
				"resistors/style": "resistor",
				inductor: "inductor",
				"inductors/style": "inductor",
				diode: "diode",
				"diodes/style": "diode",
			} as Record<string, StyleFamily>
		)[k]
		if (family) {
			const allowed: Record<StyleFamily, string[]> = {
				resistor: ["american", "european"],
				inductor: ["american", "european", "cute"],
				diode: ["full", "empty"],
				"voltage source": ["american", "european"],
				"current source": ["american", "european"],
			}
			return allowed[family].includes(v) ? style(family, v) : undefined
		}
		if (k === "voltage dir" || k === "voltage/dir") {
			const conv = ({ old: "old", noold: "noold", nold: "noold", rp: "RP", ef: "EF" } as Record<string, string>)[v]
			if (!conv) return undefined
			this.settings.voltageConvention = conv
			return `voltage dir=${conv}`
		}
		if (k === "label/align") {
			if (v !== "smart" && v !== "rotate" && v !== "straight") return undefined
			this.settings.labelOrientation = v
			return `label/align=${v}`
		}
		if (k === "voltage" || k === "voltages") {
			if (v !== "american" && v !== "european" && v !== "straight" && v !== "raised") return undefined
			if (v === "american" || v === "european") style("voltage source", v)
			this.settings.voltages = v
			return `${v} voltages`
		}
		if (k === "current" || k === "currents") {
			if (v !== "american" && v !== "european") return undefined
			return style("current source", v)
		}
		return undefined
	}

	/** The style family an alias belongs to, so `R` can pick the european resistor when asked. */
	preferredStyle(alias: string): string | undefined {
		const family = ALIAS_STYLE_FAMILY[alias.toLowerCase()]
		return family ? this.stylePrefs[family] : undefined
	}

	/** Settings for the Designer's environment panel, or undefined when the source set none. */
	designerSettings(): Record<string, string> | undefined {
		return Object.keys(this.settings).length > 0 ? { ...this.settings } : undefined
	}

	/** Remember the compass anchors of a named text box (a rectangle centred on `pos`). */
	rememberBoxAnchors(name: string, pos: { x: number; y: number }, size: { x: number; y: number }): void {
		const anchors = new Map<string, { x: number; y: number }>()
		for (const [key, [dx, dy]] of Object.entries(compassOffsets(-size.x / 2, size.x / 2, -size.y / 2, size.y / 2))) {
			anchors.set(key, { x: pos.x + dx, y: pos.y + dy })
		}
		anchors.set("center", { ...pos })
		this.namedAnchors.set(name, anchors)
	}

	/**
	 * Resolve `(name)` or `(name.anchor)`. Unknown anchors fall back to the node's position with a
	 * warning, so the path still imports and the user sees why it may be off.
	 */
	resolveReference(
		name: string,
		anchor: string | undefined,
		where: { line: number; column: number }
	): { x: number; y: number } | undefined {
		const base = this.namedPoints.get(name)
		if (!base) return undefined
		if (!anchor) return base
		const anchors = this.namedAnchors.get(name)
		// A plain \coordinate is a point: in TikZ all of its anchors (east, north, ...) coincide.
		if (!anchors) return base
		// Exact name first, then ignoring case and spacing ("pin 15" / "pin15").
		const squash = (k: string) => k.replace(/\s+/g, "").toLowerCase()
		const hit = anchors.get(anchor) ?? [...anchors.entries()].find(([k]) => squash(k) === squash(anchor))?.[1]
		if (hit) return hit
		const known = [...anchors.keys()].filter((k) => k !== "center").slice(0, 16).join(", ")
		this.collector.warning(
			`'${name}' has no anchor '${anchor}' that I know - using the position of '${name}' instead.`,
			{
				line: where.line,
				column: where.column,
				code: "transform-unknown-anchor",
				suggestion: `Anchors I know for '${name}': ${known}.`,
			}
		)
		return base
	}
}

/** Rotate an offset by a TikZ angle (counter-clockwise) in the Designer's y-down pixel frame. */
function rotateYDown(dx: number, dy: number, rotationDeg: number): [number, number] {
	if (!rotationDeg) return [dx, dy]
	const a = (rotationDeg * Math.PI) / 180
	const cos = Math.cos(a)
	const sin = Math.sin(a)
	return [dx * cos + dy * sin, -dx * sin + dy * cos]
}

/** TikZ compass anchors for a box given its left/right/top/bottom offsets (y down). */
function compassOffsets(l: number, r: number, t: number, b: number): Record<string, [number, number]> {
	const cx = (l + r) / 2
	const cy = (t + b) / 2
	return {
		north: [cx, t],
		south: [cx, b],
		east: [r, cy],
		west: [l, cy],
		"north east": [r, t],
		"north west": [l, t],
		"south east": [r, b],
		"south west": [l, b],
	}
}

/**
 * Anchor offsets of a symbol placed at the origin (Designer px, y down): its compass anchors plus
 * its pins, rotated by `rotationDeg` (TikZ sense) and scaled. The maths mirrors
 * NodeComponent.getTransformMatrix: offsets are relative to the variant's reference point.
 */
function symbolAnchorOffsets(
	symbol: ComponentSymbol,
	rotationDeg = 0,
	scale = 1
): Map<string, { x: number; y: number }> | undefined {
	const variant = symbol.getVariant([]) ?? symbol._mapping?.values().next().value
	if (!variant) return undefined
	const offsets = new Map<string, { x: number; y: number }>()
	const place = (dx: number, dy: number) => {
		const [rx, ry] = rotateYDown(dx * scale, dy * scale, rotationDeg)
		return { x: rx, y: ry }
	}
	const box = variant.viewBox
	if (box) {
		const l = box.x - variant.mid.x
		const r = box.x + box.w - variant.mid.x
		const t = box.y - variant.mid.y
		const b = box.y + box.h - variant.mid.y
		for (const [key, [dx, dy]] of Object.entries(compassOffsets(l, r, t, b))) offsets.set(key, place(dx, dy))
	}
	// Pins last, so a symbol's own pin named e.g. "north" wins over the box anchor.
	for (const pin of variant.pins ?? []) {
		if (pin.name && pin.point) offsets.set(pin.name, place(pin.point.x, pin.point.y))
	}
	offsets.set("center", { x: 0, y: 0 })
	return offsets
}

/** Compass anchor offsets of a box of `size` centred on the origin (y down). */
function boxAnchorOffsets(size: { x: number; y: number }): Map<string, { x: number; y: number }> {
	const offsets = new Map<string, { x: number; y: number }>()
	for (const [key, [dx, dy]] of Object.entries(compassOffsets(-size.x / 2, size.x / 2, -size.y / 2, size.y / 2))) {
		offsets.set(key, { x: dx, y: dy })
	}
	offsets.set("center", { x: 0, y: 0 })
	return offsets
}

// ------------- Node placement (`right`, `above left=2mm`, `anchor=west`) ----------------- //

/** TikZ placement keys and the anchor each one puts on the node's position. */
const PLACEMENT_ANCHORS: Record<string, string> = {
	right: "west",
	left: "east",
	above: "south",
	below: "north",
	"above right": "south west",
	"above left": "south east",
	"below right": "north west",
	"below left": "north east",
}
/** Direction (x right, y down) each placement key shifts the node when it has a distance. */
const PLACEMENT_DIRECTIONS: Record<string, [number, number]> = {
	right: [1, 0],
	left: [-1, 0],
	above: [0, -1],
	below: [0, 1],
	"above right": [1, -1],
	"above left": [-1, -1],
	"below right": [1, 1],
	"below left": [-1, 1],
}

interface Placement {
	anchor?: string
	/** Extra shift in Designer px (y down) from `right=2mm`, `xshift=..`, `yshift=..`. */
	shift: { x: number; y: number }
	/** Option keys used, so they don't show up as "not imported". */
	keys: Set<string>
}

/** Read `anchor=`, the placement keys and node-level shifts from a node's options. */
function placementFromOptions(
	entries: TikzOption[] | undefined,
	ctx: TransformContext | undefined,
	where: { line: number; column: number }
): Placement {
	const placement: Placement = { shift: { x: 0, y: 0 }, keys: new Set() }
	for (const e of entries ?? []) {
		const key = e.key.trim().toLowerCase()
		const value = e.value?.trim()
		if (key === "anchor" && value) {
			placement.anchor = value
			placement.keys.add(e.key)
		} else if (key in PLACEMENT_ANCHORS) {
			placement.keys.add(e.key)
			if (value && /\bof\b/.test(value)) {
				ctx?.collector.info(
					`'${e.key}=${value}' needs the positioning library, which the importer doesn't support - placed the node at its own position instead.`,
					{ ...where, code: "transform-positioning" }
				)
				continue
			}
			placement.anchor = PLACEMENT_ANCHORS[key]
			if (value) {
				const d = dimensionToPx(value, "pt")
				if (d !== undefined) {
					const [dx, dy] = PLACEMENT_DIRECTIONS[key]
					placement.shift.x += dx * d
					placement.shift.y += dy * d
				}
			}
		} else if ((key === "xshift" || key === "yshift") && value) {
			const d = dimensionToPx(value, "pt")
			if (d === undefined) continue
			if (key === "xshift") placement.shift.x += d
			else placement.shift.y -= d
			placement.keys.add(e.key)
		} else if (key === "shift" && value) {
			const v = parseShiftVector(value)
			if (!v) continue
			placement.shift.x += v.x
			placement.shift.y -= v.y
			placement.keys.add(e.key)
		}
	}
	return placement
}

/**
 * Where a node's centre goes so that its `anchor` lands on `point`. Unknown anchors keep the node
 * centred, with a warning that lists the anchors it does have.
 */
function placeNode(
	point: { x: number; y: number },
	placement: Placement,
	offsets: Map<string, { x: number; y: number }> | undefined,
	ctx: TransformContext,
	where: { line: number; column: number }
): { x: number; y: number } {
	const target = { x: point.x + placement.shift.x, y: point.y + placement.shift.y }
	if (!placement.anchor || !offsets) return target
	const anchor = normaliseAnchor(placement.anchor)
	const squash = (k: string) => k.replace(/\s+/g, "").toLowerCase()
	const offset = offsets.get(anchor) ?? [...offsets.entries()].find(([k]) => squash(k) === squash(anchor))?.[1]
	if (!offset) {
		const known = [...offsets.keys()].filter((k) => k !== "center").slice(0, 16).join(", ")
		ctx.collector.warning(`This node has no anchor '${placement.anchor}' - centred it on its position instead.`, {
			...where,
			code: "transform-unknown-anchor",
			suggestion: `Anchors it has: ${known}.`,
		})
		return target
	}
	return { x: target.x - offset.x, y: target.y - offset.y }
}

/** `base`/`mid` anchors sit on the text line; a box has none, so use the nearest compass anchor. */
function normaliseAnchor(anchor: string): string {
	const a = anchor.trim().toLowerCase().replace(/\s+/g, " ")
	const map: Record<string, string> = {
		base: "south",
		"base west": "south west",
		"base east": "south east",
		mid: "center",
		"mid west": "west",
		"mid east": "east",
		centre: "center",
	}
	return map[a] ?? anchor.trim()
}

// ------------- Affine maths for scale / shift / rotate ------------------------------------ //

/** x' = a·x + c·y + e, y' = b·x + d·y + f, in px with y up (TikZ's orientation). */
interface Affine {
	a: number
	b: number
	c: number
	d: number
	e: number
	f: number
}

const IDENTITY: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }

function scaleAffine(sx: number, sy: number): Affine {
	return { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 }
}

function translateAffine(tx: number, ty: number): Affine {
	return { a: 1, b: 0, c: 0, d: 1, e: tx, f: ty }
}

function rotateAffine(deg: number): Affine {
	const r = (deg * Math.PI) / 180
	return { a: Math.cos(r), b: Math.sin(r), c: -Math.sin(r), d: Math.cos(r), e: 0, f: 0 }
}

/** `outer ∘ inner`: apply `inner` first. TikZ adds each new transformation on the inside. */
function composeAffine(outer: Affine, inner: Affine): Affine {
	return {
		a: outer.a * inner.a + outer.c * inner.b,
		b: outer.b * inner.a + outer.d * inner.b,
		c: outer.a * inner.c + outer.c * inner.d,
		d: outer.b * inner.c + outer.d * inner.d,
		e: outer.a * inner.e + outer.c * inner.f + outer.e,
		f: outer.b * inner.e + outer.d * inner.f + outer.f,
	}
}

function applyAffine(m: Affine, x: number, y: number): { x: number; y: number } {
	return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f }
}

/** A TeX dimension such as `2mm`, `-1.5cm`, `3pt`, or a bare number in `defaultUnit`, as px. */
function dimensionToPx(value: string, defaultUnit: string): number | undefined {
	const m = /^\s*\{?\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*(cm|mm|in|pt|em|ex|px)?\s*\}?\s*$/.exec(value)
	if (!m) return undefined
	return toPixels(parseFloat(m[1]), m[2] ?? defaultUnit)
}

/** `{(1,2)}`, `(1cm,-3mm)` → px, y up. Bare numbers are centimetres, as in a TikZ coordinate. */
function parseShiftVector(value: string): { x: number; y: number } | undefined {
	const m = /^\s*\{?\s*\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*\)\s*\}?\s*$/.exec(value)
	if (!m) return undefined
	const x = dimensionToPx(m[1], "cm")
	const y = dimensionToPx(m[2], "cm")
	return x === undefined || y === undefined ? undefined : { x, y }
}

// ------------- Global style families --------------------------------------------------- //

type StyleFamily = "resistor" | "inductor" | "diode" | "voltage source" | "current source"

/** Which family each short alias belongs to (`R` follows `\ctikzset{resistor=...}`, ...). */
const ALIAS_STYLE_FAMILY: Record<string, StyleFamily> = {
	r: "resistor",
	vr: "resistor",
	l: "inductor",
	vl: "inductor",
	d: "diode",
	led: "diode",
	zd: "diode",
	zzd: "diode",
	sd: "diode",
	td: "diode",
	pd: "diode",
	tvsd: "diode",
	sr: "diode",
	v: "voltage source",
	i: "current source",
}

// ------------- Wire end markers (poles) ------------------------------------------------ //

/** CircuiTikZ pole shorthands, as in `to[R, *-o]`. Keys match PathSymbolComponent's poleChoices. */
const POLE_SHORTHANDS: Record<string, string> = {
	"*": "circ",
	o: "ocirc",
	d: "diamondpole",
	od: "odiamondpole",
	s: "squarepole",
	os: "osquarepole",
}
const POLE_KEY = /^(\*|o|d|od|s|os)?-(\*|o|d|od|s|os)?$/

/** Find a pole option (`*-o`, `-*`, `o-`, ...) among a to[...] clause's options. */
function polesFromOptions(entries: TikzOption[] | undefined): { start?: string; end?: string; key: string } | undefined {
	for (const e of entries ?? []) {
		if (e.value) continue
		const m = POLE_KEY.exec(e.key.trim())
		if (!m || (!m[1] && !m[2])) continue
		return { start: m[1] ? POLE_SHORTHANDS[m[1]] : undefined, end: m[2] ? POLE_SHORTHANDS[m[2]] : undefined, key: e.key }
	}
	return undefined
}

// ===================================================================================== //
// Statement dispatch
// ===================================================================================== //

function transformStatement(stmt: TikzStatement, ctx: TransformContext): ComponentSaveObject[] | null {
	switch (stmt.kind) {
		case "draw": {
			// \draw[scale=2, shift={(1,0)}] transforms the path's own coordinates.
			ctx.pushTransform(stmt.options?.entries, stmt)
			try {
				return transformDraw(stmt, ctx)
			} finally {
				ctx.popTransform()
			}
		}
		case "node":
			return transformNode(stmt, ctx)
		// \begin{circuitikz}[scale=2, european] and \begin{scope}[shift={(3,0)}]: their
		// transformations apply to everything up to the matching \end, and the picture's style
		// options (european, american voltages, ...) apply globally.
		case "begin-tikzpicture": {
			const used = ctx.pushTransform(stmt.options?.entries, stmt)
			const applied: string[] = []
			for (const opt of stmt.options?.entries ?? []) {
				if (used.has(opt.key)) continue
				const done = ctx.applyGlobalOption(opt.key, opt.value)
				if (done) applied.push(done)
			}
			if (applied.length > 0) {
				ctx.collector.info(`Applied the picture's style options: ${applied.join(", ")}.`, {
					line: stmt.line,
					column: stmt.column,
					code: "applied-style",
				})
			}
			return null
		}
		case "begin-scope":
			ctx.pushTransform(stmt.options?.entries, stmt)
			return null
		case "end-tikzpicture":
		case "end-scope":
			ctx.popTransform()
			return null
		case "ctikzset": {
			// Settings the Designer has an equivalent for (resistor/inductor/diode style, voltage
			// style and direction, label alignment) are applied; the rest are listed so the user
			// knows they weren't silently lost.
			const csStmt = stmt as CtikzsetStatement
			for (const opt of csStmt.options.entries) {
				const val = opt.value ? `=${opt.value}` : ""
				const done = ctx.applyGlobalOption(opt.key, opt.value)
				if (done) {
					ctx.collector.info(`Applied \\ctikzset option "${opt.key}${val}" (${done}).`, {
						line: stmt.line,
						column: stmt.column,
						code: "applied-ctikzset",
					})
					continue
				}
				ctx.collector.info(
					`\\ctikzset option "${opt.key}${val}" was not imported - the Designer has no equivalent setting.`,
					{ line: stmt.line, column: stmt.column, code: "unsupported-ctikzset" }
				)
			}
			return null
		}
		case "usetikzlibrary": {
			// Libraries are noted but don't affect component creation - emit info.
			ctx.collector.info(
				`\\usetikzlibrary was not processed - library loading is handled automatically.`,
				{ line: stmt.line, column: stmt.column, code: "info-usetikzlibrary" }
			)
			return null
		}
		case "unknown":
			// A diagnostic was already emitted at parse-time; no extra noise here.
			return null
		default:
			return null
	}
}

// ===================================================================================== //
// \draw and \path statements
// ===================================================================================== //

/**
 * Convert a `\draw` statement into one or more save objects. A single `\draw` can produce:
 *  • zero components (if it's malformed or empty),
 *  • one path-symbol (`\draw (a) to[R] (b);`),
 *  • one or more wire segments joined at corner points,
 *  • embedded node components for any inline `node[...]{...}` in the path.
 */
function transformDraw(stmt: DrawStatement, ctx: TransformContext): ComponentSaveObject[] {
	const produced: ComponentSaveObject[] = []

	// 1. Resolve all coordinates in order and note which connector separates each pair.
	const resolved = resolvePathElements(stmt.elements, ctx, stmt.line)
	if (resolved.points.length < 2) {
		// Nothing drawable. If there's an embedded node, emit that; otherwise warn.
		if (resolved.embeddedNodes.length > 0) {
			for (const en of resolved.embeddedNodes) produced.push(en)
			return produced
		}
		ctx.collector.info("A \\draw statement didn't have at least two coordinates - ignoring it.", {
			line: stmt.line,
			column: stmt.column,
			code: "transform-draw-sparse",
		})
		return produced
	}

	// 2. Shape detection - `(a) rectangle (b)` produces a RectangleComponent.
	const shapeElem = resolved.connectors.find((c) => c.keyword === "rectangle" || c.keyword === "circle")
	if (shapeElem && resolved.points.length === 2) {
		if (shapeElem.keyword === "rectangle") {
			produced.push(buildRectangleSave(resolved.points[0], resolved.points[1], stmt))
		} else {
			produced.push(buildEllipseSave(resolved.points[0], resolved.points[1], stmt))
		}
		for (const en of resolved.embeddedNodes) produced.push(en)
		return produced
	}

	// 3. Walk the connector list and emit a path-symbol for each `to[Symbol=...]` clause, grouping
	// runs of plain connectors (--, -|, |-) into wires. This handles both the simple
	//   \draw (a) to[R=1k] (b);
	// and the chained CircuiTikZ idiom
	//   \draw (a) to[V] (b) to[R] (c) to[R] (d) -- (a);
	// without the chained form collapsing into a single unadorned wire.
	const topLevelHit = stmt.options ? findSymbolInOptions(stmt.options.entries, ctx, false) : null
	let topLevelApplied = false

	// Wire-run buffer state.
	let wireStart = -1
	let wireDirs: string[] = []
	let wireStartArrow: string | undefined
	let wireEndArrow: string | undefined

	// Spline-run buffer state (consecutive `..controls..` segments get one component).
	let splineStart = -1
	let splineControls: { c1: { x: number; y: number }; c2: { x: number; y: number } }[] = []

	const flushWire = (endPointIdx: number) => {
		if (wireStart === -1) return
		const segPoints = resolved.points.slice(wireStart, endPointIdx + 1)
		if (segPoints.length >= 2) {
			const save: any = {
				type: "wire",
				points: segPoints,
				directions: wireDirs.slice(),
			}
			if (wireStartArrow) save.startArrow = wireStartArrow
			if (wireEndArrow) save.endArrow = wireEndArrow
			produced.push(save as ComponentSaveObject)
		}
		wireStart = -1
		wireDirs = []
		wireStartArrow = undefined
		wireEndArrow = undefined
	}

	const flushSpline = (endPointIdx: number) => {
		if (splineStart === -1) return
		const segPoints = resolved.points.slice(splineStart, endPointIdx + 1)
		if (segPoints.length >= 2 && splineControls.length === segPoints.length - 1) {
			type SplineAnchorSave = {
				position: { x: number; y: number }
				inHandle: { x: number; y: number } | null
				outHandle: { x: number; y: number } | null
				continuity: "corner" | "g1" | "c1"
			}
			const anchors: SplineAnchorSave[] = segPoints.map((p, i) => {
				const incoming = i > 0 ? splineControls[i - 1].c2 : null
				const outgoing = i < segPoints.length - 1 ? splineControls[i].c1 : null
				return {
					position: { x: p.x, y: p.y },
					inHandle: incoming ? { x: incoming.x - p.x, y: incoming.y - p.y } : null,
					outHandle: outgoing ? { x: outgoing.x - p.x, y: outgoing.y - p.y } : null,
					continuity: "corner",
				}
			})
			// Promote interior anchors to g1/c1 when their handles already line up.
			for (let i = 1; i < anchors.length - 1; i++) {
				const a = anchors[i]
				if (!a.inHandle || !a.outHandle) continue
				const sumX = a.inHandle.x + a.outHandle.x
				const sumY = a.inHandle.y + a.outHandle.y
				if (Math.hypot(sumX, sumY) < 1e-3) {
					a.continuity = "c1"
					continue
				}
				const inLen = Math.hypot(a.inHandle.x, a.inHandle.y)
				const outLen = Math.hypot(a.outHandle.x, a.outHandle.y)
				if (inLen > 1e-9 && outLen > 1e-9) {
					const dot = -(a.inHandle.x * a.outHandle.x + a.inHandle.y * a.outHandle.y)
					const cos = dot / (inLen * outLen)
					if (cos > Math.cos((0.5 * Math.PI) / 180)) a.continuity = "g1"
				}
			}
			produced.push({
				type: "cubic-spline",
				points: segPoints,
				anchors,
			} as unknown as ComponentSaveObject)
		}
		splineStart = -1
		splineControls = []
	}

	for (let i = 0; i < resolved.connectors.length; i++) {
		const c = resolved.connectors[i]
		let symbolHit: { symbol: ComponentSymbol; options: TikzOption[]; matchedKey: string } | null = null
		if (c.toOptions) symbolHit = findSymbolInOptions(c.toOptions.entries, ctx, false)
		// `\draw[R] (a) -- (b)` idiom: top-level symbol applies to the single segment if no
		// to-clause claimed it. We only apply it once.
		if (!symbolHit && topLevelHit && !topLevelApplied && resolved.connectors.length === 1) {
			symbolHit = topLevelHit
			topLevelApplied = true
		}

		// End markers: `to[R, *-o]` puts a dot at the start and an open circle at the end.
		const poles = polesFromOptions(c.toOptions?.entries)

		if (symbolHit) {
			flushWire(i)
			flushSpline(i)
			produced.push(buildPathSymbolSave(symbolHit, resolved.points[i], resolved.points[i + 1], stmt, ctx, poles))
			continue
		}

		// `to[short, -o]` (or just `to[-o]`) is a wire with end markers: the Designer's short
		// (or open) component carries poles, a plain wire doesn't.
		if (poles) {
			flushWire(i)
			flushSpline(i)
			const isOpen = c.toOptions?.entries.some((e) => e.key.trim().toLowerCase() === "open")
			produced.push({
				type: isOpen ? "open" : "short",
				points: [resolved.points[i], resolved.points[i + 1]],
				poles: { start: poles.start, end: poles.end },
			} as unknown as ComponentSaveObject)
			continue
		}

		// `.. controls (.) and (.) ..` - extend the current spline run.
		if (c.operator === "spline" && c.controls) {
			flushWire(i)
			if (splineStart === -1) splineStart = i
			splineControls.push(c.controls)
			continue
		}

		// A `to[...]` clause that named options but matched NO known component would otherwise be
		// degraded to a plain wire without a word. Surface it - imports must never fail silently.
		if (c.toOptions && c.toOptions.entries.length > 0) {
			const unknown = firstUnrecognisedComponentKey(c.toOptions.entries)
			if (unknown) {
				ctx.collector.warning(
					`I don't recognise the component '${unknown}' in to[...] - importing this segment as a plain wire instead.`,
					{
						line: c.line,
						column: c.column,
						code: "transform-unknown-component",
						suggestion:
							"Check the spelling, or use a supported CircuiTikZ component (see the Help tab for the list). Any label/annotation on this segment was dropped.",
					}
				)
			}
		}

		// Plain connector - extend the current wire run.
		flushSpline(i)
		if (wireStart === -1) wireStart = i
		const op = c.operator
		let dir = "--"
		if (op === "-|") dir = "-|"
		else if (op === "|-") dir = "|-"
		else if (op === "->") wireEndArrow = wireEndArrow ?? "to.tip"
		else if (op === "<-") wireStartArrow = wireStartArrow ?? "to.tip"
		else if (op === "<->") {
			wireStartArrow = wireStartArrow ?? "to.tip"
			wireEndArrow = wireEndArrow ?? "to.tip"
		} else if (op !== "--" && op !== "to") {
			ctx.collector.info(`Treating path connector '${op}' as a straight wire.`, {
				line: c.line,
				column: c.column,
				code: "transform-connector",
			})
		}
		wireDirs.push(dir)
	}
	flushWire(resolved.points.length - 1)
	flushSpline(resolved.points.length - 1)

	for (const en of resolved.embeddedNodes) produced.push(en)
	return produced
}

// ------------- Resolve a path's elements into a coord / connector sequence --------------- //

interface ResolvedPath {
	/** Concrete points in Designer pixel space - first to last along the path. */
	points: { x: number; y: number }[]
	/** One less than `points.length`; describes what joined points[i] to points[i+1]. */
	connectors: ResolvedConnector[]
	/** Embedded `node[...]{...}` save-objects picked up along the path. */
	embeddedNodes: ComponentSaveObject[]
}

interface ResolvedConnector {
	operator: string
	/** A path-keyword picked up between coordinates, e.g. "to", "rectangle", "circle". */
	keyword?: string
	toOptions?: TikzOptionList
	/** Filled in for `.. controls (c1) and (c2) ..` segments. Both points in Designer pixel space. */
	controls?: { c1: { x: number; y: number }; c2: { x: number; y: number } }
	line: number
	column: number
}

function resolvePathElements(elements: TikzPathElement[], ctx: TransformContext, stmtLine: number): ResolvedPath {
	const points: { x: number; y: number }[] = []
	const connectors: ResolvedConnector[] = []
	const embeddedNodes: ComponentSaveObject[] = []
	// Pending connector bookkeeping - the operator/keyword collected since the last coordinate.
	let pendingConn: ResolvedConnector | null = null

	const flushPendingIfCoordinatePresent = () => {
		// When a connector was declared but didn't get a trailing coordinate (e.g. trailing "--"),
		// we drop it silently.
		pendingConn = null
	}

	for (let i = 0; i < elements.length; i++) {
		const el = elements[i]
		switch (el.kind) {
			case "coord": {
				const last = points[points.length - 1]
				const isRelative = el.relative && !!last && el.coord.kind !== "named" && el.coord.kind !== "intersection"
				const abs = coordToAbsolute(el.coord, ctx, last, el.line, isRelative)
				if (!abs) break
				// Apply ++ relative semantics.
				let p = abs
				if (isRelative) p = { x: last.x + abs.x, y: last.y + abs.y }
				points.push(p)
				if (pendingConn && points.length > 1) {
					connectors.push(pendingConn)
					pendingConn = null
				}
				break
			}
			case "named-point": {
				const pt = ctx.resolveReference(el.name, el.anchor, el)
				if (!pt) {
					ctx.collector.warning(`Named point '${el.name}' isn't defined - skipping the coordinate.`, {
						line: el.line,
						column: el.column,
						code: "transform-named-point",
						suggestion:
							"Named points must be declared with \\coordinate or \\node earlier in the file, before they are used.",
					})
					flushPendingIfCoordinatePresent()
					break
				}
				points.push(pt)
				if (pendingConn && points.length > 1) {
					connectors.push(pendingConn)
					pendingConn = null
				}
				break
			}
			case "connector": {
				// Multiple connectors in a row usually means the source wrote something like "-- --";
				// just use the latest one.
				pendingConn = { operator: el.operator, line: el.line, column: el.column }
				break
			}
			case "to": {
				// "to[options]" - like a single connector with options attached.
				pendingConn = {
					operator: "to",
					keyword: "to",
					toOptions: el.options,
					line: el.line,
					column: el.column,
				}
				break
			}
			case "controls": {
				// `.. controls (c1) and (c2) ..` - resolve both control points into Designer pixel
				// space and attach to a pending connector with operator "spline". The transformer
				// later collapses runs of spline-connectors into a single CubicSplineComponent.
				const c1 = coordToAbsolute(el.c1, ctx, points[points.length - 1], el.line)
				const c2 = coordToAbsolute(el.c2, ctx, points[points.length - 1], el.line)
				if (c1 && c2) {
					pendingConn = {
						operator: "spline",
						line: el.line,
						column: el.column,
						controls: { c1, c2 },
					}
				} else {
					ctx.collector.warning(
						"Couldn't resolve control points on a `..controls..` segment - falling back to a straight wire.",
						{ line: el.line, column: el.column, code: "transform-controls-resolve" }
					)
					pendingConn = { operator: "--", line: el.line, column: el.column }
				}
				break
			}
			case "embedded-node": {
				// Embedded nodes attach to the previous coordinate - convert and continue.
				const pos = points[points.length - 1]
				if (pos) {
					// Register the node's name (if any) so later `(drain)` or `(M1)` references
					// can resolve. Covers both `coordinate (drain)` (pure bookkeeping, no body)
					// and `node[nmos] (M1) {}` (named symbol placement).
					if (el.name) ctx.rememberPoint(el.name, pos)
					// `coordinate (a)` only names the point - it must not place a box.
					if (el.command === "coordinate") break
					const save = buildEmbeddedNodeSave(el, pos, ctx)
					if (save) embeddedNodes.push(save)
				} else {
					ctx.collector.info("An inline node appeared before any coordinate - skipping it.", {
						line: el.line,
						column: el.column,
						code: "transform-embedded-node-orphan",
					})
				}
				break
			}
			case "unknown-element": {
				// A stray keyword - "rectangle", "circle", "arc", etc. Tag as the connector's
				// keyword so shape detection can use it.
				if (pendingConn) {
					pendingConn.keyword = el.source.trim() || pendingConn.keyword
				} else {
					pendingConn = {
						operator: "--",
						keyword: el.source.trim(),
						line: el.line,
						column: el.column,
					}
					if (el.source.trim() !== "rectangle" && el.source.trim() !== "circle") {
						ctx.collector.info(
							`Path keyword '${el.source.trim()}' isn't fully supported - treating it as a straight connection.`,
							{
								line: el.line,
								column: el.column,
								code: "transform-path-keyword",
							}
						)
					}
				}
				break
			}
		}
	}

	void stmtLine // reserved for future "path didn't start with a coordinate" diagnostics
	return { points, connectors, embeddedNodes }
}

// ------------- Path-symbol detection --------------------------------------------------- //

/**
 * Walk option entries looking for the first one whose key matches a known symbol's tikzName -
 * directly or through the CircuiTikZ short-form alias table.
 * `nodeMode` restricts to node symbols for \node statements.
 * `matchedKey` is the original option key the user wrote (e.g. "R") - needed later to recognise
 * the "R=1k" label idiom when the symbol's long tikzName is "american resistor".
 */
function findSymbolInOptions(
	entries: TikzOption[],
	ctx: TransformContext,
	nodeMode: boolean
): { symbol: ComponentSymbol; options: TikzOption[]; matchedKey: string } | null {
	for (const e of entries) {
		const candidate = ctx.findSymbol(e.key)
		if (candidate && candidate.isNodeSymbol === nodeMode) {
			return { symbol: candidate, options: entries, matchedKey: e.key }
		}
	}
	return null
}

/**
 * Keys that legitimately appear inside `to[...]` WITHOUT naming a component: `short`/`open` mean
 * "just a wire", and the rest are styling / label / annotation keys the extract* helpers handle.
 * Used to decide whether an unresolved `to[...]` clause is a deliberate wire or an UNKNOWN component
 * that would otherwise be degraded to a wire silently (reviewer: imports must never fail silently).
 */
const NON_COMPONENT_TO_KEYS = new Set<string>([
	// deliberate wires
	"short", "open",
	// primary label idiom + label placement
	"l", "l_", "l^", "a", "a_", "a^", "label", "label distance", "name", "n",
	// voltage / current annotations (bare and directional forms)
	"v", "v_", "v^", "v<", "v>", "v<^", "v>^", "v_<", "v_>", "v^<", "v^>",
	"i", "i_", "i^", "i<", "i>", "i_<", "i_>", "i^<", "i^>", "f", "f_", "f^",
	"voltage", "current", "voltage/distance from node", "voltage/bump b", "voltage/shift",
	"current/distance",
	// generic drawing styles
	"color", "draw", "fill", "thick", "thin", "very thick", "ultra thick", "semithick",
	"dashed", "dotted", "dash dot", "solid", "line width", "dash pattern",
	"mirror", "invert", "scale", "rotate", "pos", "midway", "near start", "near end",
	"bend left", "bend right", "out", "in", "looseness", "->", "<-", "<->", "-",
])

/**
 * Given a `to[...]` clause that matched NO component symbol, return the option key that most likely
 * WAS meant to be a component (so we can warn instead of silently importing a wire), or null when
 * the clause is a deliberate/styled wire. Heuristic: the first key that isn't a known non-component
 * (wire / label / style / annotation) key.
 */
function firstUnrecognisedComponentKey(entries: TikzOption[]): string | null {
	for (const e of entries) {
		const k = e.key.trim()
		if (!k) continue
		if (!e.value && POLE_KEY.test(k)) continue
		if (NON_COMPONENT_TO_KEYS.has(k.toLowerCase())) {
			// short/open are explicit wires - a deliberate wire, never flag the whole clause.
			if (k.toLowerCase() === "short" || k.toLowerCase() === "open") return null
			continue
		}
		return k
	}
	return null
}

// ------------- Option extraction helpers ----------------------------------------------- //

/**
 * Strip math-mode `$...$` and outer `{...}` delimiters from a TikZ value string.
 * CTD exports labels wrapped in `$...$` (e.g. `v=$V_R$`); internally we store
 * only the inner TeX (e.g. `V_R`) because MathJaxProperty re-wraps on render.
 */
function stripMathDelimiters(s: string): string {
	let t = s.trim()
	if (t.startsWith("{") && t.endsWith("}")) t = t.slice(1, -1).trim()
	if (t.startsWith("$") && t.endsWith("$")) t = t.slice(1, -1).trim()
	return t
}

/**
 * Extract voltage information from a component's option list.
 * Recognises keys: `v`, `v^`, `v_`, `v>`, `v<`, and combined forms like `v^>`, `v_<`.
 * Also captures: `voltage/distance from node`, `voltage/bump b`, `voltage/shift`, `voltage` (style).
 * Returns the save-object fragment that `Voltageable.applyJson()` expects, or null.
 */
function extractVoltageFromOptions(entries: TikzOption[], consumed: Set<string>): { label: string; pos?: string; dir?: string; dist?: number; bump?: number; shift?: number; style?: string } | null {
	let voltageLabel: string | undefined
	let pos: string | undefined
	let dir: string | undefined
	let dist: number | undefined
	let bump: number | undefined
	let shift: number | undefined
	let style: string | undefined

	for (const e of entries) {
		const k = e.key
		// Match voltage key patterns: v, v^, v_, v>, v<, v^>, v_<, v>^, v<_, etc.
		if (/^v[_^]?[<>]?$/.test(k) || /^v[<>][_^]?$/.test(k)) {
			if (e.value) voltageLabel = stripMathDelimiters(e.value)
			// Parse position (^ or _) and direction (> or <) from the key
			for (const ch of k.slice(1)) {
				if (ch === "^" || ch === "_") pos = ch
				if (ch === ">" || ch === "<") dir = ch
			}
			consumed.add(k)
		} else if (k === "voltage/distance from node" && e.value) {
			dist = parseFloat(e.value)
			consumed.add(k)
		} else if (k === "voltage/bump b" && e.value) {
			bump = parseFloat(e.value)
			consumed.add(k)
		} else if (k === "voltage/shift" && e.value) {
			shift = parseFloat(e.value)
			consumed.add(k)
		} else if (k === "voltage" && e.value) {
			// `voltage=european` sets the voltage display style
			style = e.value
			consumed.add(k)
		}
	}

	if (!voltageLabel) return null
	const result: { label: string; pos?: string; dir?: string; dist?: number; bump?: number; shift?: number; style?: string } = { label: voltageLabel }
	if (pos) result.pos = pos
	if (dir) result.dir = dir
	if (dist !== undefined && !isNaN(dist)) result.dist = dist
	if (bump !== undefined && !isNaN(bump)) result.bump = bump
	if (shift !== undefined && !isNaN(shift)) result.shift = shift
	if (style) result.style = style
	return result
}

/**
 * Extract current information from a component's option list.
 * Recognises keys: `i`, `i^`, `i_`, `i>`, `i<`, and combined forms.
 * Also captures: `current/distance`.
 * Returns the save-object fragment that `Currentable.applyJson()` expects, or null.
 */
function extractCurrentFromOptions(entries: TikzOption[], consumed: Set<string>): { label: string; below?: boolean; backwards?: boolean; start?: boolean; dist?: number } | null {
	let currentLabel: string | undefined
	let below: boolean | undefined
	let backwards: boolean | undefined
	let start: boolean | undefined
	let dist: number | undefined

	for (const e of entries) {
		const k = e.key
		// Match current key patterns: i, i^, i_, i>, i<, i>^, i_<, i^>, i<_, etc.
		if (/^i[_^]?[<>]?$/.test(k) || /^i[<>][_^]?$/.test(k)) {
			if (e.value) currentLabel = stripMathDelimiters(e.value)
			const modifiers = k.slice(1)
			for (const ch of modifiers) {
				if (ch === "_") below = true
				if (ch === "^") below = false
				if (ch === "<") backwards = true
				if (ch === ">") backwards = false
			}
			// Determine 'start' from modifier ordering: i>^ means direction then position (start=true)
			// i^> means position then direction (start=false, the default)
			if (modifiers.length >= 2) {
				const firstIsDir = modifiers[0] === ">" || modifiers[0] === "<"
				if (firstIsDir) start = true
			}
			consumed.add(k)
		} else if (k === "current/distance" && e.value) {
			dist = parseFloat(e.value)
			consumed.add(k)
		}
	}

	if (!currentLabel) return null
	const result: { label: string; below?: boolean; backwards?: boolean; start?: boolean; dist?: number } = { label: currentLabel }
	if (below !== undefined) result.below = below
	if (backwards !== undefined) result.backwards = backwards
	if (start !== undefined) result.start = start
	if (dist !== undefined && !isNaN(dist)) result.dist = dist
	return result
}

/**
 * Extract the component label from the option list.
 * Recognises keys: `l`, `l_`, `l^`, and `label distance`.
 * Returns the save-object fragment that `PathLabelable.applyJson()` expects, or null.
 */
function extractPathLabelFromOptions(entries: TikzOption[], consumed: Set<string>): { value: string; otherSide?: boolean; distance?: { value: number; unit: string } } | null {
	let labelValue: string | undefined
	let otherSide: boolean | undefined
	let distance: { value: number; unit: string } | undefined

	for (const e of entries) {
		const k = e.key
		if (k === "l" || k === "l_" || k === "l^") {
			if (e.value) labelValue = stripMathDelimiters(e.value)
			if (k === "l_") otherSide = true
			consumed.add(k)
		} else if (k === "label distance" && e.value) {
			const m = e.value.match(/^([0-9.eE+-]+)\s*(cm|mm|pt|in|em|ex)?$/)
			if (m) {
				distance = { value: parseFloat(m[1]), unit: m[2] || "cm" }
			}
			consumed.add(k)
		}
	}

	if (!labelValue) return null
	const result: { value: string; otherSide?: boolean; distance?: { value: number; unit: string } } = { value: labelValue }
	if (otherSide) result.otherSide = otherSide
	if (distance && !isNaN(distance.value)) result.distance = distance
	return result
}

/**
 * Extract stroke information from a component's option list.
 * Recognises: `color=`, `draw=`, `line width=`, `draw opacity=`,
 * and keyword shortcuts `thick`, `thin`, `very thick`, `ultra thick`, etc.
 * Also recognises dash patterns: `dashed`, `dotted`, `densely dashed`, etc.
 * Returns the save-object fragment that `Strokable.applyJson()` expects, or null.
 */
function extractStrokeFromOptions(entries: TikzOption[], consumed: Set<string>): { color?: string; opacity?: number; width?: { value: number; unit: string }; style?: string } | null {
	let color: string | undefined
	let opacity: number | undefined
	let width: { value: number; unit: string } | undefined
	let style: string | undefined

	// Width keyword shortcuts (LaTeX defaults in pt)
	const widthKeywords: Record<string, number> = {
		"ultra thin": 0.1, "very thin": 0.2, "thin": 0.4, "semithick": 0.6,
		"thick": 0.8, "very thick": 1.2, "ultra thick": 1.6,
	}

	// Dash style keywords → strokeStyleChoices keys
	const dashKeywords: Record<string, string> = {
		"solid": "solid", "dotted": "dotted", "densely dotted": "denselydotted",
		"loosely dotted": "looselydotted", "dashed": "dashed", "densely dashed": "denselydashed",
		"loosely dashed": "looselydashed", "dash dot": "dashdot", "densely dash dot": "denselydashdot",
		"loosely dash dot": "looselydashdot", "dash dot dot": "dashdotdot",
		"densely dash dot dot": "denselydashdotdot", "loosely dash dot dot": "looselydashdotdot",
	}

	for (const e of entries) {
		const k = e.key
		if ((k === "color" || k === "draw") && e.value) {
			color = e.value
			consumed.add(k)
		} else if (k === "draw" && !e.value) {
			// bare `draw` just means "stroke with default" - no color info
			consumed.add(k)
		} else if (k === "draw opacity" && e.value) {
			opacity = parseFloat(e.value)
			consumed.add(k)
		} else if (k === "line width" && e.value) {
			const m = e.value.match(/^([0-9.eE+-]+)\s*(pt|cm|mm|in)?$/)
			if (m) width = { value: parseFloat(m[1]), unit: m[2] || "pt" }
			consumed.add(k)
		} else if (widthKeywords[k] !== undefined) {
			width = { value: widthKeywords[k], unit: "pt" }
			consumed.add(k)
		} else if (dashKeywords[k] !== undefined) {
			style = dashKeywords[k]
			consumed.add(k)
		}
	}

	if (!color && opacity === undefined && !width && !style) return null
	const result: { color?: string; opacity?: number; width?: { value: number; unit: string }; style?: string } = {}
	if (color) result.color = color
	if (opacity !== undefined && !isNaN(opacity)) result.opacity = opacity
	if (width) result.width = width
	if (style) result.style = style
	return result
}

/**
 * Extract fill information from a component's option list.
 * Recognises: `fill=<color>`, `fill opacity=<number>`.
 * Returns the save-object fragment that `Fillable.applyJson()` expects, or null.
 */
function extractFillFromOptions(entries: TikzOption[], consumed: Set<string>): { color?: string; opacity?: number } | null {
	let color: string | undefined
	let opacity: number | undefined

	for (const e of entries) {
		if (e.key === "fill" && e.value) {
			color = e.value
			consumed.add(e.key)
		} else if (e.key === "fill" && !e.value) {
			consumed.add(e.key)
		} else if (e.key === "fill opacity" && e.value) {
			opacity = parseFloat(e.value)
			consumed.add(e.key)
		}
	}

	if (!color && opacity === undefined) return null
	const result: { color?: string; opacity?: number } = {}
	if (color) result.color = color
	if (opacity !== undefined && !isNaN(opacity)) result.opacity = opacity
	return result
}

/**
 * Emit an info diagnostic for every TikZ option that was parsed but not consumed by any
 * extraction function. This prevents silent failures - the user always sees what was dropped.
 */
function reportUnconsumedOptions(
	entries: TikzOption[],
	consumed: Set<string>,
	ctx: TransformContext,
	line: number,
	column?: number
): void {
	for (const e of entries) {
		if (consumed.has(e.key)) continue
		const val = e.value ? `=${e.value}` : ""
		ctx.collector.info(
			`Option "${e.key}${val}" was not imported - this property is not yet supported by the importer.`,
			{
				line,
				column,
				code: "unsupported-option",
				suggestion: "You may need to set this property manually after import.",
			}
		)
	}
}

// ------------- PathSymbolComponent save-object ------------------------------------------- //

function buildPathSymbolSave(
	hit: { symbol: ComponentSymbol; options: TikzOption[]; matchedKey: string },
	start: { x: number; y: number },
	end: { x: number; y: number },
	stmt: DrawStatement,
	ctx: TransformContext,
	poles?: { start?: string; end?: string; key: string }
): ComponentSaveObject {
	// Track which option keys have been consumed so we can report the rest.
	const consumed = new Set<string>()
	if (poles) consumed.add(poles.key)

	// The symbol's own key is always consumed (e.g. "R" in `to[R=1k]`).
	consumed.add(hit.matchedKey)
	if (hit.symbol.tikzName && hit.symbol.tikzName !== hit.matchedKey) {
		consumed.add(hit.symbol.tikzName)
	}

	// Collect any extra options the symbol recognises - best-effort string matching against
	// possibleOptions and enumOptions.
	const recognised: string[] = []
	const known = new Set<string>()
	for (const o of hit.symbol.possibleOptions) known.add(o.name)
	for (const e of hit.symbol.possibleEnumOptions) for (const o of e.options) known.add(o.name)
	for (const o of hit.options) {
		if (o.key === hit.matchedKey || o.key === hit.symbol.tikzName) continue
		if (known.has(o.key)) {
			recognised.push(o.key)
			consumed.add(o.key)
		}
	}

	// Capture `name=...` where present.
	let name: string | undefined
	for (const o of hit.options) {
		if (o.key === "name" && o.value) {
			name = o.value
			consumed.add("name")
		}
	}

	// Extract the primary label from the "R=1k" idiom (value on the symbol's matched key).
	let primaryLabel: string | undefined
	for (const o of hit.options) {
		if ((o.key === hit.matchedKey || o.key === hit.symbol.tikzName) && o.value) {
			primaryLabel = stripMathDelimiters(o.value)
		}
	}

	// Extract rotation from options.
	const rotation = numericOption(hit.options, "rotate") ?? numericOption(hit.options, "rotation")
	if (rotation !== undefined) {
		consumed.add("rotate")
		consumed.add("rotation")
	}

	// Extract voltage, current, label, stroke, fill from the option list.
	const voltage = extractVoltageFromOptions(hit.options, consumed)
	const current = extractCurrentFromOptions(hit.options, consumed)
	const pathLabel = extractPathLabelFromOptions(hit.options, consumed)
	const stroke = extractStrokeFromOptions(hit.options, consumed)
	const fill = extractFillFromOptions(hit.options, consumed)

	// Build the save object.
	const save: any = {
		type: "path",
		id: hit.symbol.tikzName,
		points: [start, end],
	}
	if (recognised.length > 0) save.options = recognised
	if (name) save.name = name
	if (rotation !== undefined) save.rotation = rotation

	// Label: prefer the explicit `l=` label if present; fall back to the "R=1k" primary label.
	if (pathLabel) {
		save.label = pathLabel
	} else if (primaryLabel) {
		save.label = { value: primaryLabel }
	}

	// Voltage, current, stroke, fill - attach if extracted.
	if (voltage) save.voltage = voltage
	if (current) save.current = current
	if (stroke) save.stroke = stroke
	if (fill) save.fill = fill
	if (poles) save.poles = { start: poles.start, end: poles.end }

	// Report any options that weren't consumed by any of the above extractors.
	reportUnconsumedOptions(hit.options, consumed, ctx, stmt.line, stmt.column)

	return save as ComponentSaveObject
}

// ------------- Shape primitives --------------------------------------------------------- //

function buildRectangleSave(a: { x: number; y: number }, b: { x: number; y: number }, stmt: DrawStatement): ComponentSaveObject {
	const x = (a.x + b.x) / 2
	const y = (a.y + b.y) / 2
	const w = Math.abs(a.x - b.x)
	const h = Math.abs(a.y - b.y)
	return {
		type: "rect",
		position: { x, y },
		size: { x: w, y: h },
	} as unknown as ComponentSaveObject
	// Note: stmt retained for future stroke/fill extraction from options.
	void stmt
}

function buildEllipseSave(a: { x: number; y: number }, b: { x: number; y: number }, stmt: DrawStatement): ComponentSaveObject {
	// CircuiTikZ `circle` uses the second coord's x as radius. We support the common form
	// `(cx,cy) circle (r)` by interpreting b as {x:r, y:r}.
	const position = { x: a.x, y: a.y }
	// Designer's ellipse size is {x:radiusX, y:radiusY} - default to equal radii for circles.
	const radius = Math.abs(b.x) || Math.abs(b.y) || 10
	return {
		type: "ellipse",
		position,
		size: { x: radius, y: radius },
	} as unknown as ComponentSaveObject
	void stmt
}

// ===================================================================================== //
// \node and \coordinate statements
// ===================================================================================== //

function transformNode(stmt: NodeStatement, ctx: TransformContext): ComponentSaveObject[] | null {
	// Resolve the coordinate first so it's available both for the output and for the named-point
	// table.
	let pos: { x: number; y: number } | undefined
	if (stmt.at) {
		const abs = coordToAbsolute(stmt.at, ctx, undefined, stmt.line)
		if (abs) pos = abs
	}

	if (stmt.name && pos) ctx.rememberPoint(stmt.name, pos)

	// \coordinate (without a label) is pure bookkeeping - no visible component.
	if (stmt.command === "coordinate") return null

	if (!pos) {
		ctx.collector.warning("A \\node didn't have an 'at (x,y)' position I could understand - skipping it.", {
			line: stmt.line,
			column: stmt.column,
			code: "transform-node-no-pos",
			suggestion: "Write the position as `at (x,y)` with numeric coordinates.",
		})
		return null
	}

	// Did the user tag it with a node-symbol name?
	if (stmt.options) {
		const hit = findSymbolInOptions(stmt.options.entries, ctx, true)
		if (hit) {
			// Track consumed options for unconsumed-option diagnostics.
			const consumed = new Set<string>()
			consumed.add(hit.matchedKey)
			if (hit.symbol.tikzName && hit.symbol.tikzName !== hit.matchedKey) {
				consumed.add(hit.symbol.tikzName)
			}

			const shape = nodeShape(stmt.options.entries, ctx, consumed)
			const placement = placementFromOptions(stmt.options.entries, ctx, stmt)
			for (const k of placement.keys) consumed.add(k)
			const offsets = symbolAnchorOffsets(hit.symbol, shape.rotation, shape.scale)
			const at = placeNode(pos, placement, offsets, ctx, stmt)

			const save: any = {
				type: "node",
				id: hit.symbol.tikzName,
				position: at,
			}
			if (stmt.name) save.name = stmt.name
			if (shape.rotation) save.rotation = shape.rotation
			if (shape.scale !== 1) save.scale = { x: shape.scale, y: shape.scale }
			if (stmt.name) {
				ctx.rememberPoint(stmt.name, at)
				ctx.rememberSymbolAnchors(stmt.name, at, hit.symbol, shape.rotation, shape.scale)
			}
			if (stmt.label && stmt.label.length > 0) {
				save.label = { value: stripMathDelimiters(stmt.label) }
			}

			// Extract stroke and fill for node symbols.
			const stroke = extractStrokeFromOptions(stmt.options.entries, consumed)
			const fill = extractFillFromOptions(stmt.options.entries, consumed)
			if (stroke) save.stroke = stroke
			if (fill) save.fill = fill

			// Report unconsumed options.
			reportUnconsumedOptions(stmt.options.entries, consumed, ctx, stmt.line, stmt.column)

			return [save as ComponentSaveObject]
		}
	}

	// Fall-back: a plain node with a label renders as a rectangle with text.
	const textContent = stmt.label ?? ""

	// An EMPTY node carrying bracket options (e.g. `\node[nonexistentsymbol] at (..) {}`) was almost
	// certainly meant to be a symbol that we didn't recognise - don't drop it into an empty box
	// silently. A node WITH text is a legitimate label, and a `[draw]`/shape box is deliberate, so
	// only warn for the empty, non-box case. (reviewer: imports must never fail silently.)
	if (textContent.trim().length === 0 && stmt.options && stmt.options.entries.length > 0) {
		const BOX_KEYS = new Set(["draw", "rectangle", "circle", "ellipse", "fill"])
		const isDeliberateBox = stmt.options.entries.some((e) => BOX_KEYS.has(e.key.trim().toLowerCase()))
		// Placement and shifts (anchor=west, above, xshift=2mm) don't name a symbol.
		const placementKeys = placementFromOptions(stmt.options.entries, undefined, stmt).keys
		const symbolish = stmt.options.entries.filter((e) => !placementKeys.has(e.key))
		if (!isDeliberateBox && symbolish.length > 0) {
			const key = symbolish[0]?.key?.trim() || "?"
			ctx.collector.warning(
				`I don't recognise the node symbol '${key}' - importing it as an empty text box instead.`,
				{
					line: stmt.line,
					column: stmt.column,
					code: "transform-unknown-node-symbol",
					suggestion:
						"Check the spelling, or use a supported node symbol (transistors, grounds, sources - see the Help tab).",
				}
			)
		}
	}

	const size = { x: estimateTextWidthPx(textContent), y: 24 }
	const at = placeNode(pos, placementFromOptions(stmt.options?.entries, ctx, stmt), boxAnchorOffsets(size), ctx, stmt)
	const save: any = {
		type: "rect",
		position: at,
		size,
	}
	if (stmt.name) {
		save.name = stmt.name
		ctx.rememberPoint(stmt.name, at)
		ctx.rememberBoxAnchors(stmt.name, at, save.size)
	}
	if (textContent.length > 0) {
		save.text = { text: textContent }
	}
	// A TikZ node only gets a border with `draw`; a plain `\node {text}` is just text.
	if (!drawsBorder(stmt.options?.entries)) save.stroke = { opacity: 0 }
	return [save as ComponentSaveObject]
}

/**
 * Rotation and scale of a node symbol: its own `rotate` / `scale` options, plus the enclosing
 * scale and rotation when `transform shape` is on.
 */
function nodeShape(entries: TikzOption[], ctx: TransformContext, consumed: Set<string>): { rotation: number; scale: number } {
	const inherited = ctx.shapeTransform()
	let rotation = inherited.rotation
	let scale = inherited.scale
	const own = numericOption(entries, "rotate") ?? numericOption(entries, "rotation")
	if (own !== undefined) {
		rotation += own
		consumed.add("rotate")
		consumed.add("rotation")
	}
	const s = numericOption(entries, "scale")
	if (s !== undefined && s > 0) {
		scale *= s
		consumed.add("scale")
	}
	// Keep exported numbers tidy: 1e-15 from atan2 is 0.
	rotation = Math.round(rotation * 1e6) / 1e6
	scale = Math.round(scale * 1e6) / 1e6
	if (!rotation) rotation = 0
	return { rotation, scale }
}

/** True when a node's options ask TikZ to draw its border (`draw`, `draw=red`, ...). */
function drawsBorder(entries: TikzOption[] | undefined): boolean {
	return !!entries?.some((e) => {
		const k = e.key.trim().toLowerCase()
		return k === "draw" && e.value?.trim().toLowerCase() !== "none"
	})
}

function buildEmbeddedNodeSave(
	el: Extract<TikzPathElement, { kind: "embedded-node" }>,
	pos: { x: number; y: number },
	ctx: TransformContext
): ComponentSaveObject | null {
	// Try to match a node-symbol tag first.
	if (el.options) {
		const hit = findSymbolInOptions(el.options.entries, ctx, true)
		if (hit) {
			const shape = nodeShape(el.options.entries, ctx, new Set())
			const offsets = symbolAnchorOffsets(hit.symbol, shape.rotation, shape.scale)
			const at = placeNode(pos, placementFromOptions(el.options.entries, ctx, el), offsets, ctx, el)
			const save: any = { type: "node", id: hit.symbol.tikzName, position: at }
			if (shape.rotation) save.rotation = shape.rotation
			if (shape.scale !== 1) save.scale = { x: shape.scale, y: shape.scale }
			if (el.name) {
				save.name = el.name
				ctx.rememberPoint(el.name, at)
				ctx.rememberSymbolAnchors(el.name, at, hit.symbol, shape.rotation, shape.scale)
			}
			if (el.label && el.label.length > 0) save.label = { value: el.label }
			return save as ComponentSaveObject
		}
	}
	// Fallback - a labelled rectangle.
	const text = el.label ?? ""
	const size = { x: estimateTextWidthPx(text), y: 24 }
	const at = placeNode(pos, placementFromOptions(el.options?.entries, ctx, el), boxAnchorOffsets(size), ctx, el)
	const save: any = {
		type: "rect",
		position: at,
		size,
	}
	if (el.name) {
		save.name = el.name
		ctx.rememberPoint(el.name, at)
		ctx.rememberBoxAnchors(el.name, at, save.size)
	}
	if (text.length > 0) save.text = { text }
	if (!drawsBorder(el.options?.entries)) save.stroke = { opacity: 0 }
	return save as ComponentSaveObject
}

// ===================================================================================== //
// Coordinate conversion
// ===================================================================================== //

/**
 * Convert a parsed {@link TikzCoordinate} into Designer pixel space.
 * CircuiTikZ uses centimetres with Y pointing up; Designer uses pixels with Y pointing down.
 *
 * Returns undefined if we can't make sense of the coordinate (e.g. a raw fallback that isn't a
 * recognisable format). That always emits a diagnostic.
 */
function coordToAbsolute(
	coord: TikzCoordinate,
	ctx: TransformContext,
	_relativeOrigin: { x: number; y: number } | undefined,
	fallbackLine: number,
	/** A `++(dx,dy)` displacement: scale and rotate it, but don't shift it. */
	asVector = false
): { x: number; y: number } | undefined {
	// Canvas coordinates go through the current scale / shift / rotate; named ones are already
	// final positions, as in TikZ.
	const canvas = (x: number, yUp: number) => (asVector ? ctx.vectorToDesigner(x, yUp) : ctx.toDesigner(x, yUp))
	switch (coord.kind) {
		case "xy": {
			return canvas(toPixels(coord.x, coord.xUnit ?? "cm"), toPixels(coord.y, coord.yUnit ?? "cm"))
		}
		case "named": {
			const p = ctx.resolveReference(coord.name, coord.anchor, { line: coord.line || fallbackLine, column: coord.column })
			if (p) return p
			ctx.collector.warning(`Coordinate refers to unknown point '${coord.name}'.`, {
				line: coord.line || fallbackLine,
				column: coord.column,
				code: "transform-coord-named",
				suggestion: "Make sure the name was defined earlier with \\coordinate or \\node.",
			})
			return undefined
		}
		case "polar": {
			const theta = (coord.angle * Math.PI) / 180
			const r = toPixels(coord.radius, coord.radiusUnit ?? "cm")
			return canvas(Math.cos(theta) * r, Math.sin(theta) * r)
		}
		case "intersection": {
			// TikZ's `(A |- B)` / `(A -| B)` shorthand: take x from one named point and y
			// from the other. Emit a targeted warning if either side is unknown so the user
			// sees which name needs to be declared, rather than a generic "couldn't parse".
			const where = { line: coord.line || fallbackLine, column: coord.column }
			const xp = ctx.resolveReference(coord.xFrom, coord.xAnchor, where)
			const yp = ctx.resolveReference(coord.yFrom, coord.yAnchor, where)
			if (!xp || !yp) {
				const missing = [!xp && coord.xFrom, !yp && coord.yFrom].filter(Boolean).join(", ")
				ctx.collector.warning(
					`Intersection coordinate references unknown point${missing.includes(",") ? "s" : ""} '${missing}' - using (0,0) as a fallback.`,
					{
						line: coord.line || fallbackLine,
						column: coord.column,
						code: "transform-coord-intersection",
						suggestion: "Both sides of '|-' / '-|' must be declared earlier with \\coordinate or \\node.",
					}
				)
				return { x: xp?.x ?? 0, y: yp?.y ?? 0 }
			}
			return { x: xp.x, y: yp.y }
		}
		case "raw": {
			ctx.collector.warning(
				`Couldn't parse coordinate '${coord.raw}' - using (0,0) as a fallback so the rest of the path still imports.`,
				{
					line: coord.line || fallbackLine,
					column: coord.column,
					code: "transform-coord-raw",
					suggestion: "Supported forms are (x,y), (angle:radius), and named references like (R1).",
				}
			)
			return { x: 0, y: 0 }
		}
	}
}

const CM_TO_PX = 4800 / 127 // matches impSVGNumber.unitConvertMap.cm.px

function toPixels(value: number, unit: string): number {
	switch (unit) {
		case "cm":
			return value * CM_TO_PX
		case "mm":
			return value * (CM_TO_PX / 10)
		case "in":
			return value * 96
		case "pt":
			return value * (4 / 3)
		case "em":
			// Rough approximation: 1em ≈ 10pt at default document size.
			return value * 10 * (4 / 3)
		case "ex":
			return value * 5 * (4 / 3)
		case "px":
			return value
		default:
			return value * CM_TO_PX
	}
}

// ===================================================================================== //
// Utility helpers
// ===================================================================================== //

function numericOption(entries: TikzOption[], key: string): number | undefined {
	for (const e of entries) {
		if (e.key === key && e.value) {
			const n = parseFloat(e.value)
			if (!Number.isNaN(n)) return n
		}
	}
	return undefined
}

/**
 * Rough text-width estimate for fallback rectangles. Designer's auto-sizing kicks in once the
 * text field is set, so this only affects the initial placeholder box - better to err a bit wide
 * than to have a tiny unreadable box. ~9px per character is a reasonable mean for 12pt sans.
 */
function estimateTextWidthPx(text: string): number {
	const len = text.length || 1
	return Math.max(40, Math.min(500, len * 9))
}

/** Unused at runtime; kept so downstream modules can reference TikzPathConnector strictly. */
export type __ConnectorAlias = TikzPathConnector
