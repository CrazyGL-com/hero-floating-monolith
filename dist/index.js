import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useContent, useHeroAnimationFrame, useHeroReady, } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   Floating Monolith — raymarched glossy slab.

   Physics statement
     A polished obsidian monolith, slowly rotating, with light strips
     travelling along its faces.  Material is a metallic-ish glossy:
     mirror-tinted reflection of an environment + Schlick Fresnel +
     direct-light Phong specular.  Roughness softens the env reflection
     by jittering the reflected ray across multiple samples and
     averaging — the cheap-and-faithful PBR shortcut.
     The "light strips" are an emissive overlay applied to the SURFACE
     of the box in box-local UV space: thin animated bands that loop
     downward over time.

   Algorithm
     - SDF rounded box; ray-march with bounding-sphere early-out.
     - Hit point in WORLD coords is mapped back into BOX-LOCAL coords
       (via the inverse rotation) so we can identify which face was hit
       and compute box-local UVs.
     - Reflection direction = reflect(rd, N).  Sample procedural HDRI
       (vertical gradient + scattered radial softboxes — never any
       horizontal continuous bands, see skill catalog) at that direction.
     - Roughness: jitter the reflected direction by a small random vec
       hashed from the hit point + time, then sample. Single jitter
       sample is cheap and looks correct enough at small roughness.
     - Direct-light Phong specular + Schlick Fresnel rim.
     - Emissive strips: in box-local coordinates, render
         strip = smoothstep(width, 0.0, |fract(localY * count - t) - 0.5|)
       multiplied by the strip colour at full intensity, additively
       added on top of the material so they punch.
     - Cinematic background gradient.

   References
     - Inigo Quilez, "distance functions" — sdRoundBox, smin (iquilezles.org).
     - Schlick Fresnel approximation.
     - liquid-metal-orb's HDRI rules: NO horizontal continuous structure
       (it stretches around the equator on equirect projection).

   Coordinate spaces
     fragCoord — pixel coords [0..res.x] × [0..res.y]
     fragUV    — aspect-corrected centred [-aspect/2..aspect/2] × [-0.5..0.5]
     world     — orb-centred world; ray origin at (0, 0, 3.6)
     boxLocal  — world rotated by inverse(R(time)); box axis-aligned
     u_input   — runtime pointer in 0..1, top-left origin (Y FLIPPED vs world)
   ───────────────────────────────────────────────────────────────────────── */
const VERT = `#version 300 es
in vec2 a_position;
void main() { gl_Position = vec4(a_position, 0.0, 1.0); }`;
const FRAG = `#version 300 es
precision highp float;
out vec4 outColor;

uniform vec2  u_resolution;
uniform float u_time;
uniform vec2  u_input;
uniform float u_inputActive;

uniform vec3  u_tint;
uniform float u_metallic;
uniform float u_roughness;
uniform float u_fresnelStrength;
uniform vec3  u_rim;

uniform vec3  u_strip;
uniform float u_stripIntensity;
uniform float u_stripCount;
uniform float u_stripSpeed;

uniform vec3  u_boxSize;          // half extents (W, H, D)
uniform float u_cornerRound;
uniform float u_rotateSpeed;
uniform float u_pointerTilt;
uniform float u_offsetX;          // monolith world-x offset (per layout)

uniform vec3  u_bgTop;
uniform vec3  u_bgBot;
uniform vec3  u_envSun;
uniform vec3  u_envFill;
uniform float u_transparent;

const float PI = 3.14159265359;
const float TAU = 6.28318530718;

// SDF rounded box (iq).
float sdRoundBox(vec3 p, vec3 b, float r) {
	vec3 q = abs(p) - b + vec3(r);
	return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}

mat3 rotY(float a) {
	float c = cos(a), s = sin(a);
	return mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c);
}
mat3 rotX(float a) {
	float c = cos(a), s = sin(a);
	return mat3(1.0, 0.0, 0.0, 0.0, c, s, 0.0, -s, c);
}

// Map a world-space point into BOX-LOCAL coords by undoing the same
// rotation we applied to the box.
mat3 boxRotInverse(float t, vec2 ptr) {
	float ang = t * u_rotateSpeed;
	float tiltY = (u_inputActive > 0.5 ? (ptr.x - 0.5) * 2.0 : 0.0) * u_pointerTilt * 0.4;
	float tiltX = (u_inputActive > 0.5 ? (ptr.y - 0.5) * 2.0 : 0.0) * u_pointerTilt * 0.25;
	// Forward transform: rotY(ang + tiltY) * rotX(tiltX). Inverse is the
	// transpose of each, in reverse order: rotX(-tiltX) * rotY(-(ang+tiltY)).
	return rotX(-tiltX) * rotY(-(ang + tiltY));
}
mat3 boxRotForward(float t, vec2 ptr) {
	float ang = t * u_rotateSpeed;
	float tiltY = (u_inputActive > 0.5 ? (ptr.x - 0.5) * 2.0 : 0.0) * u_pointerTilt * 0.4;
	float tiltX = (u_inputActive > 0.5 ? (ptr.y - 0.5) * 2.0 : 0.0) * u_pointerTilt * 0.25;
	return rotY(ang + tiltY) * rotX(tiltX);
}

float mapMonolith(vec3 worldP, mat3 inv) {
	vec3 q = inv * (worldP - vec3(u_offsetX, 0.0, 0.0));
	return sdRoundBox(q, u_boxSize, u_cornerRound);
}

vec3 calcNormal(vec3 worldP, mat3 inv) {
	const float e = 0.0015;
	vec2 k = vec2(1.0, -1.0);
	float d0 = mapMonolith(worldP + k.xyy * e, inv);
	float d1 = mapMonolith(worldP + k.yyx * e, inv);
	float d2 = mapMonolith(worldP + k.yxy * e, inv);
	float d3 = mapMonolith(worldP + k.xxx * e, inv);
	return normalize(k.xyy * d0 + k.yyx * d1 + k.yxy * d2 + k.xxx * d3);
}

// Hash for roughness jitter — PCG-style integer hash on float bits, no
// fract(sin) anywhere (would moire when amplified, see skill anti-patterns).
uint pcg(uint v) {
	v = v * 747796405u + 2891336453u;
	uint w = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u;
	return (w >> 22u) ^ w;
}
float hashF(vec3 p) {
	uvec3 u = floatBitsToUint(p);
	uint h = pcg(u.x ^ pcg(u.y ^ pcg(u.z)));
	return float(h) * (1.0 / 4294967295.0);
}

// Procedural studio HDRI — vertical gradient + scattered radial soft-
// boxes. NO horizontal continuous structure (would stretch as bands
// around the equator). See skill anti-patterns / liquid-metal-orb.
vec3 sampleEnv(vec3 dir) {
	float t = clamp(0.5 + 0.5 * dir.y, 0.0, 1.0);
	vec3 sky = mix(u_bgBot, u_bgTop, smoothstep(0.0, 1.0, t));

	// Discrete softboxes — each is a Gaussian blob in dir-space.
	// Positions are scattered across lat/long so reflections show
	// distinct highlights as the monolith rotates.
	vec3 lights[6];
	lights[0] = normalize(vec3( 0.45,  0.85,  0.35));
	lights[1] = normalize(vec3(-0.55,  0.50, -0.30));
	lights[2] = normalize(vec3( 0.10,  0.30,  0.95));
	lights[3] = normalize(vec3(-0.30,  0.95, -0.10));
	lights[4] = normalize(vec3( 0.85,  0.10, -0.50));
	lights[5] = normalize(vec3(-0.85,  0.20,  0.45));

	// Hot key.
	float key = pow(max(0.0, dot(dir, lights[0])), 80.0);
	sky += u_envSun * key * 1.8;
	float keyHalo = pow(max(0.0, dot(dir, lights[0])), 14.0);
	sky += u_envSun * keyHalo * 0.18;

	// Soft fills.
	for (int i = 1; i < 6; i++) {
		float d = pow(max(0.0, dot(dir, lights[i])), 18.0);
		sky += (i == 1 ? u_envFill : (i % 2 == 0 ? u_envFill * 0.7 : vec3(0.85, 0.92, 1.0))) * d * 0.32;
	}
	return sky;
}

void main() {
	vec2 res = u_resolution;
	vec2 fragUV = (gl_FragCoord.xy - 0.5 * res) / min(res.x, res.y);

	// Background — vertical sky gradient + subtle vignette. Skipped in
	// transparent mode so the slab composites over the page bg; the
	// monolith's own shading (env reflections, strips) is independent
	// of the bg colours.
	float bgT = clamp(0.5 + fragUV.y, 0.0, 1.0);
	vec3 col = (u_transparent > 0.5) ? vec3(0.0) : mix(u_bgBot, u_bgTop, bgT);

	// Camera setup — slightly elevated to look down at the slab.
	vec3 ro = vec3(0.0, 0.05, 3.6);
	vec3 rd = normalize(vec3(fragUV, -1.6));

	vec2 ptrIn = u_input;
	mat3 inv = boxRotInverse(u_time, ptrIn);
	mat3 fwd = boxRotForward(u_time, ptrIn);

	// Bounding-sphere early-out keeps off-monolith pixels at almost zero
	// march cost (radius covers the rotated box in any orientation).
	float boundR = length(u_boxSize) + u_cornerRound + 0.05;
	vec3 L = ro - vec3(u_offsetX, 0.0, 0.0);
	float bb = dot(rd, -L);
	float cc = dot(L, L) - boundR * boundR;
	float disc = bb * bb - cc;
	bool hit = false;
	float t = 0.0;
	if (disc > 0.0) {
		t = max(0.0, bb - sqrt(disc) - 0.05);
		for (int i = 0; i < 64; i++) {
			vec3 p = ro + rd * t;
			float d = mapMonolith(p, inv);
			if (d < 0.0015) { hit = true; break; }
			if (t > 9.0) break;
			t += d * 0.92;
		}
	}

	if (hit) {
		vec3 worldP = ro + rd * t;
		vec3 N = calcNormal(worldP, inv);
		vec3 V = -rd;
		float ndv = max(0.0, dot(N, V));
		float fres = pow(1.0 - ndv, 5.0);

		// Pure-mirror reflection of the procedural HDRI.
		vec3 reflDir = reflect(rd, N);
		// Roughness: a single jittered tap. At u_roughness ~ 0.08 the offset
		// is small enough that one extra sample is plenty; we average it
		// with the primary tap to soften.
		vec3 jitter = vec3(
			hashF(worldP + vec3(0.13, 0.71, 0.0)) - 0.5,
			hashF(worldP + vec3(0.91, 0.33, 4.7)) - 0.5,
			hashF(worldP + vec3(0.27, 1.13, 8.1)) - 0.5
		);
		vec3 reflRough = normalize(reflDir + jitter * u_roughness * 0.6);
		vec3 envRefl = (sampleEnv(reflDir) + sampleEnv(reflRough)) * 0.5;

		// F0-tinted material.  At metallic=1 reflection IS the surface.
		vec3 mirror = envRefl * u_tint;
		vec3 matte  = u_tint * (0.18 + 0.5 * ndv);
		vec3 mat = mix(matte, mirror, u_metallic);

		// Direct sun specular on top of the env reflection.
		vec3 sunDir = normalize(vec3(0.45, 0.85, 0.35));
		vec3 H = normalize(V + sunDir);
		float specSharp = pow(max(0.0, dot(N, H)), 220.0);
		float specBroad = pow(max(0.0, dot(N, H)), 28.0);
		mat += u_envSun * specSharp * 2.0;
		mat += u_envSun * specBroad * 0.18;

		// Schlick rim.
		mat += u_rim * fres * 0.45 * u_fresnelStrength;

		// HDR boost — bright reflections punch beyond the texture's 0..1
		// range, like real HDRI does.
		float refLum = dot(envRefl, vec3(0.299, 0.587, 0.114));
		mat += envRefl * u_tint * pow(refLum, 4.0) * 0.5 * u_metallic;

		// Light strips in BOX-LOCAL coords. Strips are SHORT moving glints,
		// not full-face stripes — they enter from one end of the face,
		// travel along its primary axis, and fade out at the other end.
		// That reads as "light streaks running across the surface" rather
		// than a flag pattern.
		vec3 nLocal = inv * N;
		vec3 pLocal = inv * (worldP - vec3(u_offsetX, 0.0, 0.0));
		vec3 absN = abs(nLocal);
		// Side faces (|nx| or |nz| dominant) get vertical glints running up
		// the face. Top / bottom faces are skipped — strips on the cap of
		// a tall slab look weird.
		float strips = 0.0;
		if (u_stripCount > 0.5 && u_stripIntensity > 0.0
		    && (absN.x >= absN.y || absN.z >= absN.y)) {
			// Primary axis = vertical (pLocal.y); secondary = perpendicular
			// (pLocal.x for left/right faces, pLocal.z for front/back).
			float along = pLocal.y;                              // vertical along face
			float across = absN.x >= absN.z ? pLocal.z : pLocal.x;
			float halfH = u_boxSize.y;
			float halfA = absN.x >= absN.z ? u_boxSize.z : u_boxSize.x;
			float t01 = clamp(along / halfH * 0.5 + 0.5, 0.0, 1.0);   // 0 (bottom) -> 1 (top)
			// stripCount glints travel down the face. We unwrap a
			// time-shifted phase per glint and check distance to its centre.
			for (int i = 0; i < 16; i++) {
				if (i >= int(u_stripCount)) break;
				float fi = float(i);
				float phase = mod(u_time * u_stripSpeed * 0.18 - fi / max(u_stripCount, 1.0), 1.0);
				// phase runs 0..1: 0 = glint just appeared at top,
				// 1 = exited at bottom.
				float gy = 1.0 - phase;                                // y-position 0..1
				float dy = abs(t01 - gy);
				// Tight band along, slightly wider across so the glint
				// reads as a moving ribbon, not a dot.
				float bandY = exp(-pow(dy / 0.06, 2.0));
				float bandX = exp(-pow((across / max(halfA, 0.001)) / 0.95, 6.0));
				// Fade in / out at the very ends of the face.
				float endsFade = smoothstep(0.0, 0.06, phase) * smoothstep(0.0, 0.06, 1.0 - phase);
				strips += bandY * bandX * endsFade;
			}
		}
		mat += u_strip * strips * u_stripIntensity;

		col = mat;
	} else {
		// Soft contact glow projected to screen, plus a vignette.
		vec2 monoScreen = vec2(u_offsetX / 1.6, -u_boxSize.y * 0.22);
		float ground = exp(-pow(length((fragUV - monoScreen) * vec2(0.7, 1.6)), 2.0) * 8.0);
		col += u_rim * 0.10 * ground;
		// Vignette only over the opaque sky bg — with transparent on it
		// would just paint a faint dark ring on top of the page bg.
		if (u_transparent < 0.5) {
			float r = length(fragUV);
			col *= 1.0 - smoothstep(0.55, 1.4, r) * 0.45;
		}
	}

	// Filmic grain.
	uvec2 v = uvec2(gl_FragCoord.xy)
	        + uvec2(floatBitsToUint(u_time), floatBitsToUint(u_time * 1.6180339));
	v = v * 1664525u + 1013904223u;
	v.x += v.y * 1664525u;
	v.y += v.x * 1664525u;
	v ^= (v >> 16u);
	float g = float(v.x) * (1.0 / 4294967295.0);
	col += (g - 0.5) * 0.012;

	// Transparent mode: alpha = 1 inside the slab (clean silhouette);
	// elsewhere alpha derives from the soft contact glow, so the
	// shadow under the slab still reads against the page bg.
	float alpha = 1.0;
	if (u_transparent > 0.5) {
		if (hit) {
			alpha = 1.0;
		} else {
			vec2 monoScreen = vec2(u_offsetX / 1.6, -u_boxSize.y * 0.22);
			float ground = exp(-pow(length((fragUV - monoScreen) * vec2(0.7, 1.6)), 2.0) * 8.0);
			alpha = clamp(ground * 0.55, 0.0, 1.0);
		}
	}

	outColor = vec4(clamp(col, 0.0, 1.0), alpha);
}`;
function parseHex(hex) {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(full, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const err = gl.getShaderInfoLog(s);
        console.error('[floating-monolith] compile failed:', err);
        gl.deleteShader(s);
        throw new Error(err || 'compile failed');
    }
    return s;
}
function MonolithHero(props) {
    const { size, input, reducedMotion, layout = 'content-left', tint = '#dbe6ff', metallic = 1, roughness = 0.08, fresnelStrength = 1, rimColor = '#a26cff', stripColor = '#5cf2ff', stripIntensity = 1.4, stripCount = 3, stripSpeed = 1, boxHeight = 1.6, boxWidth = 0.55, boxDepth = 0.32, cornerRound = 0.04, rotateSpeed = 0.18, pointerTilt = 0.3, bgTopColor = '#0c0a18', bgBottomColor = '#020208', envSunColor = '#fff1d6', envFillColor = '#a26cff', transparent = false, } = props;
    const content = useContent(props);
    useHeroReady(props);
    const canvasRef = React.useRef(null);
    const glRef = React.useRef(null);
    const programRef = React.useRef(null);
    const uRef = React.useRef({});
    const offsetX = layout === 'content-left' ? 0.7 : layout === 'content-right' ? -0.7 : 0.0;
    React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        const gl = canvas.getContext('webgl2', { antialias: false, alpha: true, premultipliedAlpha: false });
        if (!gl)
            return;
        glRef.current = gl;
        try {
            const program = gl.createProgram();
            gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERT));
            gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAG));
            gl.linkProgram(program);
            if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
                console.error('[floating-monolith] link failed:', gl.getProgramInfoLog(program));
                throw new Error('link');
            }
            programRef.current = program;
            const buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
            const loc = gl.getAttribLocation(program, 'a_position');
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            for (const name of [
                'u_resolution', 'u_time', 'u_input', 'u_inputActive',
                'u_tint', 'u_metallic', 'u_roughness', 'u_fresnelStrength', 'u_rim',
                'u_strip', 'u_stripIntensity', 'u_stripCount', 'u_stripSpeed',
                'u_boxSize', 'u_cornerRound', 'u_rotateSpeed', 'u_pointerTilt', 'u_offsetX',
                'u_bgTop', 'u_bgBot', 'u_envSun', 'u_envFill', 'u_transparent',
            ]) {
                uRef.current[name] = gl.getUniformLocation(program, name);
            }
            gl.useProgram(program);
        }
        catch {
            /* fall through */
        }
    }, []);
    React.useEffect(() => {
        const canvas = canvasRef.current;
        const gl = glRef.current;
        if (!canvas || !gl)
            return;
        // Render at 0.7× scale — raymarch is fill-rate bound and the surface
        // is smooth enough that the downscale is invisible.
        const renderScale = 0.7;
        const dpr = Math.min(size.dpr, 1.5) * renderScale;
        const w = Math.max(1, Math.floor(size.width * dpr));
        const h = Math.max(1, Math.floor(size.height * dpr));
        if (canvas.width !== w)
            canvas.width = w;
        if (canvas.height !== h)
            canvas.height = h;
        gl.viewport(0, 0, w, h);
    }, [size.width, size.height, size.dpr]);
    const effRotate = reducedMotion ? 0 : rotateSpeed;
    const effStripSpeed = reducedMotion ? 0 : stripSpeed;
    useHeroAnimationFrame(props.rootRef, ({ elapsed }) => {
        const gl = glRef.current;
        const program = programRef.current;
        const canvas = canvasRef.current;
        if (!gl || !program || !canvas)
            return;
        const u = uRef.current;
        const [tR, tG, tB] = parseHex(tint);
        const [rR, rG, rB] = parseHex(rimColor);
        const [strR, strG, strB] = parseHex(stripColor);
        const [topR, topG, topB] = parseHex(bgTopColor);
        const [botR, botG, botB] = parseHex(bgBottomColor);
        const [snR, snG, snB] = parseHex(envSunColor);
        const [flR, flG, flB] = parseHex(envFillColor);
        gl.uniform2f(u.u_resolution, canvas.width, canvas.height);
        gl.uniform1f(u.u_time, elapsed);
        // u_input passes Y top-left; the shader flips it where needed.
        gl.uniform2f(u.u_input, input.x, 1 - input.y);
        gl.uniform1f(u.u_inputActive, input.active ? 1 : 0);
        gl.uniform3f(u.u_tint, tR, tG, tB);
        gl.uniform1f(u.u_metallic, metallic);
        gl.uniform1f(u.u_roughness, roughness);
        gl.uniform1f(u.u_fresnelStrength, fresnelStrength);
        gl.uniform3f(u.u_rim, rR, rG, rB);
        gl.uniform3f(u.u_strip, strR, strG, strB);
        gl.uniform1f(u.u_stripIntensity, stripIntensity);
        gl.uniform1f(u.u_stripCount, stripCount);
        gl.uniform1f(u.u_stripSpeed, effStripSpeed);
        gl.uniform3f(u.u_boxSize, boxWidth, boxHeight, boxDepth);
        gl.uniform1f(u.u_cornerRound, cornerRound);
        gl.uniform1f(u.u_rotateSpeed, effRotate);
        gl.uniform1f(u.u_pointerTilt, pointerTilt);
        gl.uniform1f(u.u_offsetX, offsetX);
        gl.uniform3f(u.u_bgTop, topR, topG, topB);
        gl.uniform3f(u.u_bgBot, botR, botG, botB);
        gl.uniform3f(u.u_envSun, snR, snG, snB);
        gl.uniform3f(u.u_envFill, flR, flG, flB);
        gl.uniform1f(u.u_transparent, transparent ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
    const contentAlign = layout === 'content-left'
        ? { justifyContent: 'flex-start', textAlign: 'left', paddingLeft: 'clamp(2rem, 6vw, 5rem)', paddingRight: '50%' }
        : layout === 'content-right'
            ? { justifyContent: 'flex-end', textAlign: 'right', paddingRight: 'clamp(2rem, 6vw, 5rem)', paddingLeft: '50%' }
            : { justifyContent: 'center', textAlign: 'center' };
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { style: { position: 'absolute', inset: 0, zIndex: 0, overflow: 'hidden' }, children: _jsx("canvas", { ref: canvasRef, className: "crazygl-monolith-canvas", "aria-hidden": "true" }) }), _jsx("crazygl-content", { style: {
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    zIndex: 1,
                    pointerEvents: 'none',
                    ...contentAlign,
                }, children: _jsx("div", { className: "crazygl-monolith-content", children: content.node }) })] }));
}
export default function FloatingMonolith(props) {
    return _jsx(CrazyGLWrapper, { hero: MonolithHero, metadata: metadata, ...props });
}
export { metadata };
