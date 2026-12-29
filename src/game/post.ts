import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

const VERT = 'varying vec2 p; void main() { p = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
const pass = (fragmentShader: string, uniforms: Record<string, unknown>, extra: THREE.ShaderMaterialParameters = {}) => new FullScreenQuad(new THREE.ShaderMaterial({
  vertexShader: VERT, fragmentShader: `varying vec2 p;\n${fragmentShader}`, uniforms: Object.fromEntries(Object.entries(uniforms).map(([k, value]) => [k, { value }])),
  depthTest: false, depthWrite: false, ...extra,
}));
const LEVELS = 4;

/** Soft shade where surfaces meet, glow around bright things, a blur towards the edges at speed, and a light colour grade, in one final pass. */
export class PostChain {
  private scene = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4, depthTexture: new THREE.DepthTexture(1, 1) });
  private shade = [0, 1].map(() => new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, format: THREE.RGFormat, depthBuffer: false }));
  private glow = Array.from({ length: LEVELS }, () => new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false }));
  private down = pass(`uniform sampler2D map; uniform vec2 texel; uniform float cut; void main() {
    vec3 c = vec3(0.0);
    for (int i = 0; i < 4; i++) {
      vec3 s = min(texture2D(map, p + texel * vec2(i % 2 == 0 ? -1.0 : 1.0, i < 2 ? -1.0 : 1.0)).rgb, vec3(12.0));
      // Dividing by brightness keeps one tiny highlight from flickering across the whole glow.
      float l = max(s.r, max(s.g, s.b));
      c += cut > 0.0 ? s * smoothstep(cut, cut + 1.2, l) / (1.0 + l * 0.25) : s;
    }
    gl_FragColor = vec4(c * 0.25, 1.0); }`, { map: null, texel: new THREE.Vector2(), cut: 0 });
  private up = pass(`uniform sampler2D map; uniform vec2 texel; void main() {
    vec3 c = texture2D(map, p).rgb * 4.0;
    for (int i = 0; i < 4; i++) c += texture2D(map, p + texel * vec2(i % 2 == 0 ? -1.0 : 1.0, i < 2 ? -1.0 : 1.0)).rgb * 2.0;
    gl_FragColor = vec4(c / 12.0, 1.0); }`, { map: null, texel: new THREE.Vector2() }, { blending: THREE.AdditiveBlending, transparent: true });
  /** Ambient occlusion: how much of the sky around a point is hidden by what is near it. Red is the light left, green the distance. */
  private occlude = pass(`uniform sampler2D depth; uniform vec2 lens, clip, texel; uniform float tall;
    float away(vec2 q) { return clip.x * clip.y / (clip.y - texture2D(depth, q).x * (clip.y - clip.x)); }
    // Snapped to a pixel of the depth, or place and depth would disagree by half of one.
    vec3 spot(vec2 q) { q = (floor(q / texel) + 0.5) * texel; float z = away(q); return vec3((q * 2.0 - 1.0) * lens * z, -z); }
    void main() {
      vec3 at = spot(p);
      float z = -at.z;
      if (z > 120.0) { gl_FragColor = vec4(1.0); return; }
      // The neighbour that is nearer in depth lies on the same surface.
      vec3 l = at - spot(p - vec2(texel.x, 0.0)), r = spot(p + vec2(texel.x, 0.0)) - at, d = at - spot(p - vec2(0.0, texel.y)), u = spot(p + vec2(0.0, texel.y)) - at;
      vec3 n = normalize(cross(abs(l.z) < abs(r.z) ? l : r, abs(d.z) < abs(u.z) ? d : u));
      float reach = 0.9, wide = min(reach / (z * lens.y * 2.0), 0.16), hidden = 0.0;
      float turn = 6.2832 * fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      for (int i = 0; i < 10; i++) {
        float k = (float(i) + 0.5) / 10.0, a = turn + float(i) * 2.39996;
        vec2 q = p + vec2(cos(a) * tall, sin(a)) * wide * k;
        if (q != clamp(q, 0.0, 1.0)) continue; // nothing is known beyond the edge of the screen
        vec3 v = spot(q) - at;
        float len = length(v);
        hidden += max(dot(v, n) / (len + 1e-4) - 0.12 - z * 0.002, 0.0) * smoothstep(reach * 1.6, reach * 0.4, len);
      }
      gl_FragColor = vec4(clamp(1.0 - hidden * 0.24, 0.0, 1.0) * (1.0 - smoothstep(70.0, 120.0, z)) + smoothstep(70.0, 120.0, z), min(z / 120.0, 1.0), 0.0, 1.0);
    }`, { depth: this.scene.depthTexture, lens: new THREE.Vector2(), clip: new THREE.Vector2(), texel: new THREE.Vector2(), tall: 1 });
  /** Evens out the grain, but not across edges. */
  private smooth = pass(`uniform sampler2D map; uniform vec2 texel; void main() {
    vec2 c = texture2D(map, p).rg; float sum = c.r, n = 1.0;
    for (int x = -2; x <= 2; x++) for (int y = -2; y <= 2; y++) {
      vec2 s = texture2D(map, p + texel * vec2(x, y)).rg;
      float w = max(0.0, 1.0 - abs(s.g - c.g) / (0.006 + c.g * 0.06));
      sum += s.r * w; n += w;
    }
    gl_FragColor = vec4(sum / n, c.g, 0.0, 1.0); }`, { map: this.shade[0]!.texture, texel: new THREE.Vector2() });
  private final = pass(`uniform sampler2D map, glow, shade; uniform float rush, aspect; void main() {
    vec2 out2 = p - vec2(0.5, 0.52);
    float edge = smoothstep(0.22, 0.75, length(out2 * vec2(min(aspect, 1.8) * 0.62, 1.0)));
    vec3 c = texture2D(map, p).rgb;
    if (rush * edge > 0.02) {
      // The start of the samples is shuffled per pixel, which hides the steps between them.
      float j = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      for (int i = 0; i < 6; i++) c += texture2D(map, p - out2 * edge * rush * 0.075 * (float(i) + j) / 6.0).rgb;
      c /= 7.0;
    }
    // Direct sun is not blocked by nearby corners, so bright surfaces keep most of their light.
    float bright = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c *= mix(texture2D(shade, p).r, 1.0, smoothstep(0.35, 1.3, bright) * 0.65);
    c += texture2D(glow, p).rgb * 0.26;
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = max(mix(vec3(l), c, 1.06), 0.0) * (1.0 - 0.2 * edge);
    gl_FragColor = vec4(c, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`, { map: this.scene.texture, glow: this.glow[0]!.texture, shade: this.shade[1]!.texture, rush: 0, aspect: 1 });

  /** What the scene is drawn into, so shaders can be compiled for it ahead of time. */
  get target() { return this.scene; }
  setSize(w: number, h: number) {
    this.scene.setSize(w, h);
    for (const s of this.shade) s.setSize(Math.max(1, w >> 1), Math.max(1, h >> 1));
    this.glow.forEach((g, i) => g.setSize(Math.max(1, w >> (i + 1)), Math.max(1, h >> (i + 1))));
  }
  /** `rush` 0..1 is how strongly speed blurs the edges, `covered` the part of the width that nobody sees. */
  render(r: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, rush: number, covered = 0) {
    // A little more than is seen, because glow and shade look beyond the edge.
    for (const t of [this.scene, ...this.shade, ...this.glow]) { t.scissorTest = covered > 0; t.scissor.set(Math.floor(t.width * covered * 0.95), 0, t.width, t.height); }
    const u = (q: FullScreenQuad) => (q.material as THREE.ShaderMaterial).uniforms, auto = r.autoClear;
    r.setRenderTarget(this.scene);
    r.render(scene, camera);
    const o = u(this.occlude), up = Math.tan((camera.fov * Math.PI) / 360), [raw, even] = this.shade as [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
    o.lens!.value.set(up * camera.aspect, up); o.clip!.value.set(camera.near, camera.far); o.texel!.value.set(1 / this.scene.width, 1 / this.scene.height); o.tall!.value = 1 / camera.aspect;
    r.setRenderTarget(raw); this.occlude.render(r);
    u(this.smooth).texel!.value.set(1 / raw.width, 1 / raw.height);
    r.setRenderTarget(even); this.smooth.render(r);
    let from: THREE.WebGLRenderTarget = this.scene;
    this.glow.forEach((g, i) => {
      const d = u(this.down);
      d.map!.value = from.texture; d.texel!.value.set(0.5 / g.width, 0.5 / g.height); d.cut!.value = i ? 0 : 1.05;
      r.setRenderTarget(g);
      this.down.render(r);
      from = g;
    });
    r.autoClear = false;
    for (let i = LEVELS - 1; i > 0; i--) {
      const s = this.glow[i]!, d = u(this.up);
      d.map!.value = s.texture; d.texel!.value.set(1 / s.width, 1 / s.height);
      r.setRenderTarget(this.glow[i - 1]!);
      this.up.render(r);
    }
    r.autoClear = auto;
    r.setRenderTarget(null);
    u(this.final).rush!.value = rush; u(this.final).aspect!.value = this.scene.width / this.scene.height;
    this.final.render(r);
  }
  dispose() {
    for (const t of [this.scene, ...this.shade, ...this.glow]) t.dispose();
    for (const q of [this.occlude, this.smooth, this.down, this.up, this.final]) { q.material.dispose(); q.dispose(); }
  }
}
