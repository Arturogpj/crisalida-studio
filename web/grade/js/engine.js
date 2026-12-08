// engine.js: the picture engine of the grade tool. WebGL2 with float targets. One ES module, no DOM beyond the canvas.
//
// ============================================================================================ THE FORMULAS
// Every control of a look (look.js) and what it does to each pixel. Names: c = sRGB code value 0..1 (what a file stores),
// lin(c) = linear light, enc() = back to code values. OKLab / OKLCh (Bjorn Ottosson 2020): L lightness 0..1 (mid grey 18% = 0.565),
// C chroma (0 grey, ~0.30 the strongest screen colours), h hue in degrees. "w" = a weight 0..1.
//
// STAGE ORDER: source -> 0 lut(first) -> 1 camera -> 2 lens -> 3 film | digital -> 4 grade -> 5 things -> 6 lut(last) -> amount -> 7 bars
//
// 0 lut (where = first)      c = mix(c, LUT3D(c), lut.amount/100). Applied to code values, as a .cube file expects.
// 1 camera                   linear light x = lin(c) * 2^camera.exposure * WB / dot(WB, Y709)
//                            WB = 2^( 0.32t + 0.10g , -0.18g , -0.42t + 0.10g ), t = temp/100, g = tint/100 (dividing by the
//                            luminance of WB keeps brightness: temp/tint change colour only).
//                            With film on, the film sees x times the exposure gain, so +stops roll off through the film's own
//                            print shoulder. With film off, see "digital" below.
// SIZE                       Every control is set against the picture, not the pixel, so a thumbnail, the screen and the saved
//                            file show the same look at any size. Sizes in px below are for a picture REF_W = 1280 px wide and
//                            scale with the width W: px' = px * W / 1280. Film grain, halation and dye clouds are in microns of
//                            the film frame (FORMATS), which scales the same way. A thumbnail is made from the source shrunk by a
//                            true area average, and its glow / mist / streak start from the big picture's own quarter-size copy.
// 2 lens (in linear light)   soft:     x = mix(x, 3x3 binomial blur of radius (0.5 + soft/100) px, soft/100)
//                            fringe:   red sampled at centre + d*(1+k), blue at centre + d*(1-k), k = fringe/100 * 0.006 * r^2
//                                      (d = offset from the frame centre, r = 1 at the corners)
//                            glow:     x += glow/100 * 2.0 * G, G = gaussian blur (sigma = (0.003 + 0.045*glowSize/100) * width)
//                                      of the bright part of x: x * clamp((Y - 0.45)/0.29, 0, 1)^2
//                            mist:     x = x*(1 - 0.3m) + M*0.3m + G*0.5m + 0.012m,  m = mist/100,  M = blur of everything
//                                      (sigma 2% of width): haze everywhere, softer contrast, lifted blacks
//                            streak:   x += streak/100 * 1.4 * S * (0.55, 0.8, 1.25), S = horizontal-only blur
//                                      (sigma 8% of width) of the very bright part (threshold Y 0.6): cool blue lines
//                            vignette: x *= 1 - 0.85 v * smoothstep(1 - 0.9 s, 1.15, r),  v = vignette/100, s = vignetteSize/100
// 3 film (film.on)           exactly the old film page: negative exposure E = T(enc(x/m)) * m * 2^(film.stops + flicker), T the old
//                            exposure table (linear in light), m = max(1, max(x)) so light above white keeps rising into the film; crystal
//                            grain from the mean / variance tables, halation, dye clouds, DIR inhibitor, printer lights
//                            (lnLights), print, projection (x1.5). Highlight recovery (film.hi) lifts clipped source pixels:
//                            x *= 2^(hi * t^2), t = clamp((max(c) - 0.82)/0.18, 0, 1). Weave and flicker come from the frame
//                            number (same frame = same shake). With every other stage neutral the old shader path is used as is.
//   digital (film off)       x is kept as it is, except a gentle shoulder when the earlier stages can push light above white:
//                            m = max(rgb); above m = 0.8: m' = 0.8 + 0.2 s / (1 + k s), s = (m - 0.8)/0.2, rgb *= m'/m,
//                            k = clamp(log2(headroom), 0, 1), headroom = 2^max(0, exposure) * (1 + 0.6 glow/100 + 0.3 mist/100 + 0.5 streak/100).
//                            k = 0 (a neutral look) is the identity, so the source comes out unchanged.
// 4 grade (OKLab of linear)  tone on L only, then a,b scaled by min(L'/L, 1): hue never moves, darkened colours do not glow.
//   contrast                 K = 2^(contrast/100), pivot p = 0.565 (mid grey): L < p: p (L/p)^K ; L > p: 1 - (1-p) ((1-L)/(1-p))^K
//                            (slope K at mid grey, black stays black, white stays white)
//   blacks                   L += b * (b > 0 ? 0.20 : 0.15) * (1 - L)^3, b = blacks/100 (+ lifted and milky, - crushed)
//   whites                   L += w * 0.15 * L^3, w = whites/100
//   shadows / highlights     L += s * 0.14 * 6.75 L (1-L)^2  /  L += h * 0.14 * 6.75 L^2 (1-L)   (peaks at L = 1/3 and 2/3)
//   wheels                   weights: pivot q = 0.565 + 0.2 * wheelBalance/100; shadows = 1 - smoothstep(0, q, L),
//                            highs = smoothstep(q, 1, L), mids = 1 - shadows - highs.
//                            (a, b) += w * a/100 * 0.07 * (cos h, sin h) (shadows also fade in over L 0..0.15);  L += w * l/100 * 0.12
//   bands                    hue weights interpolate smoothly between neighbouring band centres (BANDS), so they always add up to 1.
//                            greys are left alone: g = smoothstep(0.005, 0.04, C).  h += g * sum(w h_b)/100 * 45 deg ;
//                            C *= 1 + g * sum(w s_b)/100 ;  L += g * sum(w l_b)/100 * 0.12
//   sat                      C *= 1 + sat/100     (-100 grey, +100 double)
//   vibrance                 C *= max(0, 1 + v * (1 - clamp(C/0.2, 0, 1)) * (1 - 0.7 exp(-(dh/22)^2))), v = vibrance/100,
//                            dh = hue distance from 58 deg (skin)
//   twoStrip (linear rgb)    two records only, red R = r and green G = 0.8 g + 0.2 b (as the two-colour camera saw). The
//                            picture keeps the lightness L and strength C of (R, G, G) in OKLab, and its hue becomes one of the
//                            two colours the process could print: orange-red (h = 40) where R > G, blue-green (h = 190) where
//                            G > R. Mix by twoStrip/100. No true blue, purple or yellow can exist; yellows go pale, blues go teal.
//   mono (linear rgb)        Y = dot(rgb, (monoR, monoG, monoB)) / (monoR + monoG + monoB); mix toward Y by mono/100
// 5 things                   for each thing that is on: matte m (below), rgb = mix(rgb, adjusted, m), adjusted =
//                            exposure: x 2^exposure; temp / tint: the camera's WB formula; then in OKLab: contrast as above,
//                            C *= 1 + sat/100, h += hue degrees.
//   (grade and things)       a colour pushed outside the screen's range (a channel below 0) loses chroma toward the grey of its
//                            own lightness until it fits, so hue and brightness hold instead of clipping into another colour.
//   matte (from the SOURCE, quarter size, so grain never moves it): key kinds (skin, sky, greens, key) in OKLCh of the source:
//                            hue: 1 - smoothstep(hw - e, hw + e, |h - key.h|), e = max(1, soft * hw * 0.5)
//                            strength C/0.25 between s0..s1, lightness L between l0..l1, both with edges of soft*0.1 + 0.005
//                            (an end at 0 or 1 is open). Times the oval when the thing has a shape: 1 - smoothstep(1 - soft, 1, r),
//                            r = elliptical radius in picture pixels (rx share of width, ry share of height, rot degrees).
//                            area = the oval only; mask / depth = luminance of the matte source (white = inside).
//                            feather: gaussian blur, sigma = 0.5 px + feather * 3% of the width. invert: m = 1 - m (after the blur).
//   display                  after the grade the picture is coded back: c = enc(rgb)
//   curves                   c = curve_channel(curve_master(c)) per channel, curves baked with look.bakeCurve (256 samples)
//   noise                    c += noise/100 * W/1280 * 0.05 * (0.35 + 0.65 (1 - Y)^2) * (n0 + 0.35 (n1, n2, n3)), n = new each
//                            frame (per pixel; W/1280 keeps its strength the same once the picture is seen at one size)
// 6 lut (where = last)       c = mix(c, LUT3D(c), lut.amount/100)
//   amount                   c = mix(source c, c, amount/100)
// 7 bars                     black outside the centred rectangle of ratio frame.bars (never mixed by amount); an edge pixel
//                            is darkened by the share of it that falls outside
// ======================================================================================================
//
// API (see the SPEC, section 4): createEngine(canvas, {filmUrl, onProgress}) -> engine with setSource, setLook, setLut,
// setMatteSource, setView, view, imageRect, render, thumb, capture, sample, bakeLut, exportBegin / exportFrame / exportEnd,
// info, dispose. View coordinates: cx, cy are shares of the picture, (0, 0) = top left. zoom: "fit" or device pixels per picture pixel.

import { normalize, idle, bakeCurve, FORMATS, BANDS, CURVES, WHEELS, PARAMS, getPath } from "./look.js";

const GRADE_P = PARAMS.filter(p => p[0].startsWith("grade.") && typeof p[1] === "number");
/** true when the grade does nothing apart from curves (curves have their own switch) */
function gradeIdle(L) {
  const g = L.grade;
  return GRADE_P.every(p => getPath(L, p[0]) === p[4]) && WHEELS.every(w => !g.wheels[w].a && !g.wheels[w].l) && BANDS.every(([b]) => !g.bands[b].h && !g.bands[b].s && !g.bands[b].l);
}

const LN10 = Math.LN10;
// Controls measured in pixels are set for a picture this wide and scaled with the picture, so a thumbnail, the screen and the
// saved file (any size) show the same softness and noise once seen at the same size.
const REF_W = 1280;
const plainError = (plain, detail) => { const e = new Error(detail || plain); e.plain = plain; return e; };

// ------------------------------------------------------------------------------------------- shaders
const VS = "#version 300 es\nin vec2 p;out vec2 uv;void main(){uv=p*0.5+0.5;gl_Position=vec4(p,0,1);}";
const HDR = "#version 300 es\nprecision highp float;precision highp sampler3D;in vec2 uv;out vec4 o;\n";
const LUTC = "vec3 lc(vec3 v){return (clamp(v,0.,1.)*32.+0.5)/33.;}\n";
const COL = `
vec3 lin(vec3 c){c=max(c,0.);return mix(c/12.92,pow((c+0.055)/1.055,vec3(2.4)),step(0.04045,c));}
vec3 enc(vec3 c){c=clamp(c,0.,1.);return mix(c*12.92,1.055*pow(c,vec3(1./2.4))-0.055,step(0.0031308,c));}
float cbrt(float x){return sign(x)*pow(abs(x),1./3.);}
vec3 toLab(vec3 c){float l=0.4122214708*c.r+0.5363325363*c.g+0.0514459929*c.b,m=0.2119034982*c.r+0.6806995451*c.g+0.1073969566*c.b,s=0.0883024619*c.r+0.2817188376*c.g+0.6299787005*c.b;
 l=cbrt(l);m=cbrt(m);s=cbrt(s);return vec3(0.2104542553*l+0.7936177850*m-0.0040720468*s,1.9779984951*l-2.4285922050*m+0.4505937099*s,0.0259040371*l+0.7827717662*m-0.8086757660*s);}
vec3 fromLab(vec3 L){float l=L.x+0.3963377774*L.y+0.2158037573*L.z,m=L.x-0.1055613458*L.y-0.0638541728*L.z,s=L.x-0.0894841775*L.y-1.2914855480*L.z;l=l*l*l;m=m*m*m;s=s*s*s;
 return vec3(4.0767416621*l-3.3077115913*m+0.2309699292*s,-1.2684380046*l+2.6097574011*m-0.3413193965*s,-0.0041960863*l-0.7034186147*m+1.7076147010*s);}
const vec3 Y709=vec3(0.2126,0.7152,0.0722);
float conF(float l,float k){const float p=0.565;if(l<=0.)return l;if(l>=1.)return l;return l<p?p*pow(l/p,k):1.-(1.-p)*pow((1.-l)/(1.-p),k);}
// out of the screen's colours (a channel below 0): pull chroma toward the grey of the same lightness, keep hue
vec3 gamut(vec3 x,float L){if(min(x.r,min(x.g,x.b))>=0.)return x;vec3 y=vec3(L*L*L);float t=1.;for(int i=0;i<3;i++)if(x[i]<0.)t=min(t,y[i]/max(y[i]-x[i],1e-6));return mix(y,x,t);}
vec3 wbGain(float t,float g){vec3 w=exp2(vec3(0.32*t+0.10*g,-0.18*g,-0.42*t+0.10*g));return w/dot(w,Y709);}
`;
const FS = {
  // ---- the old film page's shaders, unchanged
  expo: HDR + LUTC + `uniform sampler2D tIn;uniform sampler3D tL;uniform float uGain,uHi;uniform vec2 uWv;
void main(){vec3 c=texture(tIn,uv+uWv).rgb;vec3 E=texture(tL,lc(c)).rgb;float m=max(c.r,max(c.g,c.b));float t=clamp((m-0.82)/0.18,0.,1.);
E*=exp2(uHi*t*t);o=vec4(E*uGain,1);}`,
  down: HDR + `uniform sampler2D t;uniform vec2 px;void main(){float s=0.;for(int i=0;i<2;i++)for(int j=0;j<2;j++)s+=texture(t,uv+px*(vec2(i,j)*2.-1.)).r;s*=0.25;o=vec4(s,s,0,1);}`,
  blur: HDR + `uniform sampler2D t;uniform vec2 dir;uniform vec3 sig;uniform int R;
void main(){vec3 s=max(sig,vec3(0.05));vec3 a=vec3(0),ws=vec3(0);for(int i=-R;i<=R;i++){float f=float(i);vec3 w=exp(-f*f/(2.*s*s));a+=w*texture(t,uv+dir*f).rgb;ws+=w;}o=vec4(a/ws,1);}`,
  grain: HDR + `uniform sampler2D tE,tH,tMV;uniform vec3 uHal;uniform float uArea,uPush,uGrain;uniform uint uSeed;
uvec3 pcg(uvec3 v){v=v*1664525u+1013904223u;v.x+=v.y*v.z;v.y+=v.z*v.x;v.z+=v.x*v.y;v^=v>>16u;v.x+=v.y*v.z;v.y+=v.z*v.x;v.z+=v.x*v.y;return v;}
vec3 u01(uvec3 v){return (vec3(pcg(v)>>8u)+0.5)/16777216.;}
void main(){vec2 h=texture(tH,uv).rg;vec3 E=texture(tE,uv).rgb+(0.6*h.r+0.4*h.g)*uHal;
uvec2 q=uvec2(gl_FragCoord.xy);vec3 a=u01(uvec3(q,uSeed*2u)),b=u01(uvec3(q,uSeed*2u+1u));
vec3 z=sqrt(-2.*log(a))*cos(6.2831853*b);vec3 D;float pk=1.+0.15*uPush;
for(int c=0;c<3;c++){float le=log(max(E[c],1e-7))/2.302585+uPush*0.1204;float x=(clamp((le+3.5)/7.,0.,1.)*255.+0.5)/256.;
vec2 mv=texture(tMV,vec2(x,0.5)).rg;float m=max(mv.r,0.)*pk;float v=max(mv.g,0.)/uArea*pk*pk*uGrain*uGrain;
float d=m;if(v>1e-10&&m>1e-6){float k=m*m/v;if(k>40.)d=m+sqrt(v)*z[c];else{float wh=1.-1./(9.*k)+z[c]/(3.*sqrt(k));d=(v/m)*k*pow(max(wh,0.),3.);}}
D[c]=d;}o=vec4(D,1);}`,
  fin: HDR + LUTC + `uniform sampler2D tD,tB,tPC;uniform sampler3D tN2P,tPJ,tNG;uniform mat3 uW,uKp,uKn;uniform float uBeta,uBleach,uDisp;uniform vec3 uLnL;uniform int uNeg;
void main(){vec3 D=texture(tD,uv).rgb;vec3 Bl=texture(tB,uv).rgb;vec3 A=max(D/(1.+uBeta*(uW*Bl)),0.);
vec3 rgb;if(uNeg==1){rgb=max(uKn*exp(texture(tNG,lc(A/5.)).rgb),0.);}else{
vec3 lp=(texture(tN2P,lc(A/5.)).rgb+uLnL)/2.302585;vec3 x=(clamp((lp+2.5)/5.,0.,1.)*255.+0.5)/256.;
vec3 Ap=vec3(texture(tPC,vec2(x.r,.5)).r,texture(tPC,vec2(x.g,.5)).g,texture(tPC,vec2(x.b,.5)).b);
Ap+=uBleach*dot(Ap,vec3(1./3.));rgb=max(uKp*exp(texture(tPJ,lc(Ap/5.)).rgb),0.)*uDisp;}o=vec4(rgb,1);}`,

  // ---- new: stage 0 + 1 (+ highlight recovery and weave for the film) -> linear light
  pre: HDR + COL + `uniform sampler2D tIn;uniform sampler3D tLut;uniform int uLutOn;uniform float uLutA,uLutN,uHi,uGain;uniform vec2 uWv;uniform vec3 uWB;
void main(){vec3 c=texture(tIn,uv+uWv).rgb;
if(uLutOn==1)c=mix(c,texture(tLut,(clamp(c,0.,1.)*(uLutN-1.)+0.5)/uLutN).rgb,uLutA);
vec3 x=lin(c);float m=max(c.r,max(c.g,c.b));float t=clamp((m-0.82)/0.18,0.,1.);
o=vec4(x*uGain*uWB,exp2(uHi*t*t));}`,  // alpha: the film's highlight recovery factor, used by expoL
  // the film's exposure from linear light. The old table is linear in light, so light above white is scaled into it and back
  // out: at exposure 0 this is exactly the old path, and +stops keep going up into the film's shoulder instead of clipping.
  expoL: HDR + LUTC + COL + `uniform sampler2D tIn;uniform sampler3D tL;uniform float uGain;
void main(){vec4 s=texture(tIn,uv);vec3 x=max(s.rgb,0.);float m=max(1.,max(x.r,max(x.g,x.b)));o=vec4(texture(tL,lc(enc(x/m))).rgb*m*s.a*uGain,1);}`,
  // lens: quarter-size copy of linear light
  qdown: HDR + `uniform sampler2D t;uniform vec2 px;void main(){vec3 s=vec3(0);for(int i=0;i<2;i++)for(int j=0;j<2;j++)s+=texture(t,uv+px*(vec2(i,j)*2.-1.)).rgb;o=vec4(s*0.25,1);}`,
  // lens: one direction of a gaussian, with an optional bright-pass on the way in, spaced taps for wide blurs
  lblur: HDR + `uniform sampler2D t;uniform vec2 dir;uniform float sig,stp,thr;uniform int R;
vec3 bp(vec3 s){if(thr<=0.)return s;float l=dot(s,vec3(0.2126,0.7152,0.0722));float w=clamp((l-thr)/(thr*0.4+0.11),0.,1.);return s*w*w;}
void main(){vec3 a=vec3(0);float ws=0.;for(int i=-R;i<=R;i++){float f=float(i)*stp;float w=exp(-f*f/(2.*sig*sig));a+=w*bp(texture(t,uv+dir*f).rgb);ws+=w;}o=vec4(a/ws,1);}`,
  lens: HDR + `uniform sampler2D tL,tG,tM,tS;uniform vec2 px,asp;uniform float uSoft,uSoftR,uFr,uGlow,uMist,uStreak,uVig,uVigS;
vec3 sm(vec2 p){vec3 c=texture(tL,p).rgb;if(uSoft<=0.)return c;vec2 d=px*uSoftR;
 vec3 e=texture(tL,p+vec2(d.x,0)).rgb+texture(tL,p-vec2(d.x,0)).rgb+texture(tL,p+vec2(0,d.y)).rgb+texture(tL,p-vec2(0,d.y)).rgb;
 vec3 g=texture(tL,p+d).rgb+texture(tL,p-d).rgb+texture(tL,p+vec2(d.x,-d.y)).rgb+texture(tL,p+vec2(-d.x,d.y)).rgb;
 return mix(c,(4.*c+2.*e+g)/16.,uSoft);}
void main(){vec2 d=(uv-0.5)*asp;float r2=dot(d,d);vec3 x;
if(uFr>0.){float k=uFr*0.006*r2;vec2 du=uv-0.5;x=vec3(sm(0.5+du*(1.+k)).r,sm(uv).g,sm(0.5+du*(1.-k)).b);}else x=sm(uv);
if(uGlow>0.||uMist>0.){vec3 G=texture(tG,uv).rgb;x+=G*(uGlow*2.0+uMist*0.5);}
if(uMist>0.){vec3 M=texture(tM,uv).rgb;x=x*(1.-0.3*uMist)+M*0.3*uMist+0.012*uMist;}
if(uStreak>0.)x+=texture(tS,uv).rgb*vec3(0.55,0.8,1.25)*uStreak*1.4;
if(uVig>0.)x*=1.-0.85*uVig*smoothstep(1.-0.9*uVigS,1.15,sqrt(r2));
o=vec4(x,texture(tL,uv).a);}`,

  // ---- new: stages 4 to 7 and amount, one pass. Writes CODE values (what the screen and the file get).
  post: HDR + COL + `uniform sampler2D tIn,tSrc,tCurve,tMat;uniform sampler3D tLut;
uniform int uIn,uGrade,uCurves,uLutOn,uNthing;uniform float uShK,uLutA,uLutN,uAmount,uNoise,uMono,uTwo;uniform vec2 uBars,uSz;uniform vec3 uMonoW;uniform uint uSeed;
uniform vec4 uTone;uniform float uHighs,uSat,uVib,uBal;uniform vec3 uWh[3];uniform vec3 uBand[8];uniform float uBandC[8];
uniform int uTOn[4];uniform vec4 uTA[4];uniform vec2 uTB[4];
uvec3 pcg(uvec3 v){v=v*1664525u+1013904223u;v.x+=v.y*v.z;v.y+=v.z*v.x;v.z+=v.x*v.y;v^=v>>16u;v.x+=v.y*v.z;v.y+=v.z*v.x;v.z+=v.x*v.y;return v;}
vec3 u01(uvec3 v){return (vec3(pcg(v)>>8u)+0.5)/16777216.;}
float hd(float a,float b){return abs(mod(a-b+540.,360.)-180.);}
vec3 grade(vec3 x){
 vec3 lab=toLab(max(x,0.));float L0=lab.x,L=L0;
 if(uTone.x!=0.)L=conF(L,exp2(uTone.x));
 if(uTone.y!=0.)L+=uTone.y*(uTone.y>0.?0.20:0.15)*pow(clamp(1.-L,0.,1.),3.);
 if(uTone.w!=0.){float c=clamp(L,0.,1.);L+=uTone.w*0.15*c*c*c;}
 if(uTone.z!=0.){float c=clamp(L,0.,1.);L+=uTone.z*0.14*6.75*c*(1.-c)*(1.-c);}
 if(uHighs!=0.){float c=clamp(L,0.,1.);L+=uHighs*0.14*6.75*c*c*(1.-c);}
 L=max(L,0.);vec2 ab=lab.yz*(L0>1e-5?min(L/L0,1.):0.);
 // wheels
 float q=0.565+0.2*uBal,ws=1.-smoothstep(0.,q,L),wh=smoothstep(q,1.,L),wm=max(0.,1.-ws-wh);
 vec3 W0=uWh[0],W1=uWh[1],W2=uWh[2];
 ab+=0.07*(W0.y*ws*smoothstep(0.,0.15,L)*vec2(cos(W0.x),sin(W0.x))+W1.y*wm*vec2(cos(W1.x),sin(W1.x))+W2.y*wh*vec2(cos(W2.x),sin(W2.x)));
 L+=0.12*(W0.z*ws+W1.z*wm+W2.z*wh);
 // bands, sat, vibrance in LCh
 float C=length(ab),h=degrees(atan(ab.y,ab.x));if(h<0.)h+=360.;
 float g=smoothstep(0.005,0.04,C);
 if(g>0.){vec3 bs=vec3(0);for(int i=0;i<8;i++){int j=(i+1)%8;float a=uBandC[i],b=uBandC[j];float span=mod(b-a+360.,360.);float t=mod(h-a+360.,360.);
   if(t<=span){float s=smoothstep(0.,1.,t/span);bs=uBand[i]*(1.-s)+uBand[j]*s;break;}}
  h+=g*bs.x*45.;C*=max(0.,1.+g*bs.y);L+=g*bs.z*0.12;}
 C*=1.+uSat;
 if(uVib!=0.)C*=max(0.,1.+uVib*(1.-clamp(C/0.2,0.,1.))*(1.-0.7*exp(-pow(hd(h,58.)/22.,2.))));
 float hr=radians(h);L=max(L,0.);x=gamut(fromLab(vec3(L,C*cos(hr),C*sin(hr))),L);
 if(uTwo>0.){float G=0.8*x.g+0.2*x.b;vec3 t=toLab(max(vec3(x.r,G,G),0.));float C2=length(t.yz),h2=radians(x.r>=G?40.:190.);
  x=mix(x,gamut(fromLab(vec3(t.x,C2*cos(h2),C2*sin(h2))),t.x),uTwo);}
 if(uMono>0.){float Y=dot(x,uMonoW);x=mix(x,vec3(Y),uMono);}
 return x;}
vec3 thing(vec3 x,vec4 A,vec2 B){ // A = exposure, contrast, temp, tint ; B = sat, hue
 x*=exp2(A.x);if(A.z!=0.||A.w!=0.)x*=wbGain(A.z,A.w);
 vec3 lab=toLab(max(x,0.));float L0=lab.x,L=A.y!=0.?conF(L0,exp2(A.y)):L0;vec2 ab=lab.yz*(L0>1e-5?min(L/L0,1.):0.);
 float C=length(ab)*(1.+B.x),h=atan(ab.y,ab.x)+radians(B.y);return gamut(fromLab(vec3(L,C*cos(h),C*sin(h))),L);}
void main(){
 vec3 x=texture(tIn,uv).rgb;
 if(uIn==0)x=lin(x);
 else if(uIn==1&&uShK>0.){float m=max(x.r,max(x.g,x.b));if(m>0.8){float s=(m-0.8)/0.2;x*=(0.8+0.2*s/(1.+uShK*s))/m;}}
 if(uGrade==1)x=grade(x);
 if(uNthing>0){vec4 M=texture(tMat,uv);for(int i=0;i<4;i++)if(uTOn[i]==1&&M[i]>0.002)x=mix(x,thing(x,uTA[i],uTB[i]),M[i]);}
 vec3 c=enc(x);
 if(uCurves==1){c=vec3(texture(tCurve,vec2(c.r*255./256.+0.5/256.,.5)).a,texture(tCurve,vec2(c.g*255./256.+0.5/256.,.5)).a,texture(tCurve,vec2(c.b*255./256.+0.5/256.,.5)).a);
  c=vec3(texture(tCurve,vec2(c.r*255./256.+0.5/256.,.5)).r,texture(tCurve,vec2(c.g*255./256.+0.5/256.,.5)).g,texture(tCurve,vec2(c.b*255./256.+0.5/256.,.5)).b);}
 if(uNoise>0.){vec3 a=u01(uvec3(uvec2(gl_FragCoord.xy),uSeed*3u+7u)),b=u01(uvec3(uvec2(gl_FragCoord.xy),uSeed*3u+8u));
  vec3 z=sqrt(-2.*log(a))*cos(6.2831853*b);float Y=dot(c,Y709);c+=uNoise*0.05*(0.35+0.65*(1.-Y)*(1.-Y))*(vec3(z.x)+0.35*vec3(z.y,z.z,(z.y-z.z)*0.7));c=clamp(c,0.,1.);}
 if(uLutOn==1)c=mix(c,texture(tLut,(clamp(c,0.,1.)*(uLutN-1.)+0.5)/uLutN).rgb,uLutA);
 if(uAmount<1.)c=mix(texture(tSrc,uv).rgb,c,uAmount);
 if(uBars.x<1.||uBars.y<1.){vec2 e=clamp((uBars*0.5-abs(uv-0.5))*uSz+0.5,0.,1.);c*=e.x*e.y;}  // share of the pixel inside the frame
 o=vec4(clamp(c,0.,1.),1);}`,

  // ---- mattes, from the source frame, at reduced size
  matte: HDR + COL + `uniform sampler2D tIn,tK0,tK1,tK2,tK3;uniform int uKind[4];uniform vec4 uKey[4];uniform vec4 uRng[4];uniform vec4 uShp[4];uniform vec3 uShq[4];uniform vec2 uSz;
float band(float v,float a,float b,float e){float w=1.;if(a>0.001)w*=smoothstep(a-e,a+e,v);if(b<0.999)w*=1.-smoothstep(b-e,b+e,v);return w;}
float oval(int i){vec3 q=uShq[i];if(q.z<0.5)return 1.;vec4 s=uShp[i];vec2 d=(vec2(uv.x,1.-uv.y)-s.xy)*uSz;float a=radians(q.x),ca=cos(a),sa=sin(a);
 vec2 r=vec2(ca*d.x+sa*d.y,-sa*d.x+ca*d.y)/(s.zw*uSz);float rr=length(r);return 1.-smoothstep(1.-q.y,1.+1e-3,rr);}
float mk(int i,vec3 lab,float C,float h){int k=uKind[i];if(k==0)return 0.;float m=1.;
 if(k==1){vec4 K=uKey[i],R=uRng[i];float e=max(1.,K.z*K.y*0.5);float d=abs(mod(h-K.x+540.,360.)-180.);
  float hw=K.y>=179.?1.:1.-smoothstep(K.y-e,K.y+e,d);float ee=K.z*0.1+0.005;m=hw*band(C/0.25,R.x,R.y,ee)*band(lab.x,R.z,R.w,ee);}
 else if(k==3){vec3 s=i==0?texture(tK0,uv).rgb:i==1?texture(tK1,uv).rgb:i==2?texture(tK2,uv).rgb:texture(tK3,uv).rgb;m=dot(s,vec3(0.2126,0.7152,0.0722));}
 return m*oval(i);}
void main(){vec3 lab=toLab(lin(texture(tIn,uv).rgb));float C=length(lab.yz),h=degrees(atan(lab.z,lab.y));if(h<0.)h+=360.;
 o=vec4(mk(0,lab,C,h),mk(1,lab,C,h),mk(2,lab,C,h),mk(3,lab,C,h));}`,
  mblur: HDR + `uniform sampler2D t;uniform vec2 dir;uniform vec4 sig,inv;uniform int R;uniform float stp;
void main(){vec4 s=max(sig,vec4(0.3));vec4 a=vec4(0),ws=vec4(0);for(int i=-R;i<=R;i++){float f=float(i)*stp;vec4 w=exp(-f*f/(2.*s*s));a+=w*texture(t,uv+dir*f);ws+=w;}
 vec4 m=a/ws;o=mix(m,1.-m,inv);}`,

  // ---- what the canvas shows
  disp: HDR + `uniform sampler2D tA,tB,tMat;uniform vec4 xfA,xfB;uniform vec2 cs,isz,bsz;uniform float splitX,halfX;uniform int mode,near,mch,line;uniform vec3 bg;
vec3 look(sampler2D t,vec2 iu,vec2 sz,vec4 xf){if(near==1)return texelFetch(t,ivec2(clamp(iu,0.,0.99999)*sz),0).rgb;vec2 d=0.25/xf.zw;
 return 0.25*(texture(t,iu+vec2(-d.x,-d.y)).rgb+texture(t,iu+vec2(d.x,-d.y)).rgb+texture(t,iu+vec2(-d.x,d.y)).rgb+texture(t,iu+vec2(d.x,d.y)).rgb);}
void main(){vec2 p=uv*cs;bool bef;vec4 xf;
 if(mode==1){bef=p.x<halfX;xf=bef?xfB:xfA;if(bef?p.x>=halfX-1.:p.x<halfX+1.){o=vec4(bg,1);return;}}
 else{xf=xfA;bef=mode==3||(mode==0&&p.x<splitX);}
 vec2 iu=(p-xf.xy)/xf.zw;if(any(lessThan(iu,vec2(0)))||any(greaterThan(iu,vec2(1)))){o=vec4(bg,1);return;}
 vec3 f=bef?look(tB,iu,bsz,xf):look(tA,iu,isz,xf);
 if(mch>=0){float m=texture(tMat,iu)[mch];f=mix(vec3(dot(f,vec3(0.2126,0.7152,0.0722)))*0.3,f,m);}
 if(line==1&&mode==0&&abs(p.x-splitX)<0.75)f=vec3(0.929,0.902,0.839);
 o=vec4(f,1);}`,
  // ---- a copy for reading back: averages the footprint of each output pixel, top row first
  // (also: a source made smaller by true area average for a smaller rig, or cropped by crop = share kept, top left anchored,
  //  and turned by rm = the clip's display matrix a b c d, for clips stored sideways)
  pack: HDR + `uniform sampler2D t;uniform vec2 osz,crop;uniform vec4 rm;uniform int N,flip;
void main(){vec2 q=floor(gl_FragCoord.xy);vec3 a=vec3(0);for(int i=0;i<N;i++)for(int j=0;j<N;j++){vec2 p=(q+(vec2(i,j)+0.5)/float(N))/osz;if(flip==1)p.y=1.-p.y;
 p=vec2(p.x*crop.x,1.-(1.-p.y)*crop.y);vec2 d=vec2(p.x-0.5,0.5-p.y);d=vec2(rm.x*d.x+rm.y*d.y,rm.z*d.x+rm.w*d.y);p=vec2(d.x+0.5,0.5-d.y);
 a+=textureLod(t,p,0.).rgb;}
 o=vec4(a/float(N*N),1);}`,
  // Save video: the finished frame (code values) as video YUV (BT.709, video range, 4:2:0), as the old page's yuv pass
  yuv: HDR + `uniform sampler2D tF;uniform int plane;uniform ivec2 sz;
vec3 px(int x,int y){return clamp(texelFetch(tF,ivec2(min(x,sz.x-1),sz.y-1-min(y,sz.y-1)),0).rgb,0.,1.);}
float luma(vec3 c){return dot(c,vec3(0.2126,0.7152,0.0722));}
void main(){ivec2 q=ivec2(gl_FragCoord.xy);vec4 r;
for(int k=0;k<4;k++){if(plane==0){r[k]=(16.+219.*luma(px(q.x*4+k,q.y)))/255.;}
else{int x=(q.x*4+k)*2,y=q.y*2;vec3 c=0.25*(px(x,y)+px(x+1,y)+px(x,y+1)+px(x+1,y+1));float l=luma(c);
r[k]=(128.+224.*(plane==1?(c.b-l)/1.8556:(c.r-l)/1.5748))/255.;}}o=r;}`,
};

// ------------------------------------------------------------------------------------------- engine
export async function createEngine(canvas, { filmUrl, onProgress } = {}) {
  const gl = canvas.getContext("webgl2", { antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false, alpha: false });
  if (!gl) throw plainError("This browser cannot show the graded picture: it has no WebGL2. Try a current Chrome or Edge.");
  if (!gl.getExtension("EXT_color_buffer_float")) throw plainError("This graphics card cannot do the colour maths the film needs (no float render targets).");
  gl.getExtension("OES_texture_float_linear");
  const dbg = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  const maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);

  // ---- the film tables
  let D;
  try {
    const url = filmUrl || new URL("../data/film.json", import.meta.url).href;
    const r = await fetch(url);
    if (!r.ok) throw new Error("HTTP " + r.status);
    const total = +r.headers.get("Content-Length") || 2164311, rd = r.body.getReader(), parts = []; let got = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; if (onProgress) try { onProgress(Math.min(1, got / total)); } catch (e) { } }
    const all = new Uint8Array(got); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
    D = JSON.parse(new TextDecoder().decode(all));
  } catch (e) { throw plainError("The film tables could not be loaded, so the picture engine cannot start.", "film tables: " + e.message); }

  // ---- GL helpers (same shape as the old page)
  const P = {};
  function sh(t, s) { const x = gl.createShader(t); gl.shaderSource(x, s); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x)); return x; }
  function prog(fs) {
    const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.bindAttribLocation(p, 0, "p"); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); const nm = a.name.replace(/\[0\]$/, ""); u[nm] = gl.getUniformLocation(p, a.name); }
    return { p, u };
  }
  function tex2(w, h, ifmt, fmt, type, data, filt) {
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, w, h, 0, fmt, type, data || null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt || gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt || gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); return t;
  }
  function tex3(u16) {
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_3D, t); gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, 33, 33, 33, 0, gl.RGBA, gl.HALF_FLOAT, u16);
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, p, gl.LINEAR);
    for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE); return t;
  }
  function fbo(w, h, u8) {
    const t = u8 ? tex2(w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, null, gl.NEAREST) : tex2(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, null);
    const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0); return { t, f, w, h };
  }
  const freeT = x => { if (x) { gl.deleteTexture(x.t); gl.deleteFramebuffer(x.f); } };
  const b64 = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u.buffer; };

  // Everything that lives on the graphics card is made here, at the start and again after the card was reset (context lost).
  const N2P = new Float32Array(b64(D.lut_n2p_f32));
  const T = {}; let vao = null, vb = null;
  function buildGL() {
    for (const k in FS) P[k] = prog(FS[k]);
    vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    T.expo = tex3(new Uint16Array(b64(D.lut_expo))); T.n2p = tex3(new Uint16Array(b64(D.lut_n2p))); T.proj = tex3(new Uint16Array(b64(D.lut_proj))); T.neg = tex3(new Uint16Array(b64(D.lut_neg)));
    for (const k in D.stocks) { const s = D.stocks[k]; s.tMV = tex2(256, 1, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, new Uint16Array(b64(s.mean_var))); s.tPC = tex2(256, 1, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, new Uint16Array(b64(s.print_curve))); }
    T.zero = tex2(1, 1, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, new Uint16Array(4));
    T.zero3 = (() => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_3D, t); gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); return t; })();
    T.black = tex2(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
  }
  try { buildGL(); }
  catch (e) { throw plainError("The picture engine could not start on this graphics card.", "shader: " + e.message); }

  // ---- state
  let look = normalize({}), lookVer = 1;
  let srcEl = null, srcKind = "", srcW = 0, srcH = 0, srcVer = 0, maxW = 1920;
  let inTex = null;
  let view = { mode: "after", split: 0.5, zoom: "fit", cx: 0.5, cy: 0.5, matte: -1, bg: [13 / 255, 13 / 255, 12 / 255], line: false };
  const luts = new Map();          // id -> {tex, size}
  const mattes = new Map();        // thing id -> {el, tex, w, h, ver}
  let main = null, thumbRig = null, exp = null, lastSeed = 1, lastFrame = null, chainKey = "", disposed = false;

  // A rig is one set of targets at one size; the main view, thumbnails and Save video each have their own.
  function rig(w, h) { return { W: w, H: h, t: {}, curveKey: "", curveTex: null, matteOk: false }; }
  function need(R, name, w, h, u8) { let x = R.t[name]; if (x && x.w === w && x.h === h) return x; freeT(x); return (R.t[name] = fbo(w, h, u8)); }
  function freeRig(R) { if (!R) return; for (const k in R.t) freeT(R.t[k]); R.t = {}; if (R.curveTex) gl.deleteTexture(R.curveTex); R.curveTex = null; }
  // The source as this rig needs it: the texture itself when the sizes agree; else made smaller by a true area average (so a
  // thumbnail is the big picture made small, not a blurred mipmap), or with crop: the top left W x H pixels, texel for texel.
  // rm: [a, b, c, d] of a quarter-turn display matrix; sw, sh are then the size as shown (after the turn).
  function srcFor(R, tex, sw, sh, crop, rm) {
    const turn = rm && !(rm[0] === 1 && rm[1] === 0 && rm[2] === 0 && rm[3] === 1);
    if (sw === R.W && sh === R.H && !turn) return tex;
    const S = need(R, "S", R.W, R.H), cx = crop ? R.W / sw : 1, cy = crop ? R.H / sh : 1;
    const N = Math.max(1, Math.min(8, Math.ceil(Math.max(sw * cx / R.W, sh * cy / R.H) - 1e-6)));
    pass(P.pack, S, u => { bind(u, "t", 0, tex); gl.uniform2f(u.osz, R.W, R.H); gl.uniform2f(u.crop, cx, cy); gl.uniform4fv(u.rm, turn ? rm : [1, 0, 0, 1]); gl.uniform1i(u.N, N); gl.uniform1i(u.flip, 0); });
    return S.t;
  }

  function pass(pr, out, setup) { gl.useProgram(pr.p); gl.bindFramebuffer(gl.FRAMEBUFFER, out ? out.f : null); gl.viewport(0, 0, out ? out.w : canvas.width, out ? out.h : canvas.height); setup(pr.u); gl.drawArrays(gl.TRIANGLES, 0, 3); }
  function bind(u, name, unit, t, target) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(target || gl.TEXTURE_2D, t); if (u[name]) gl.uniform1i(u[name], unit); }
  function blur(inp, tmp, out, sigUm, pitch, scale) {
    const s = sigUm.map(v => v / (pitch * (scale || 1))); const R = Math.min(48, Math.ceil(3 * Math.max(...s)));
    pass(P.blur, tmp, u => { bind(u, "t", 0, inp.t); gl.uniform2f(u.dir, 1 / inp.w, 0); gl.uniform3fv(u.sig, s); gl.uniform1i(u.R, R); });
    pass(P.blur, out, u => { bind(u, "t", 0, tmp.t); gl.uniform2f(u.dir, 0, 1 / inp.h); gl.uniform3fv(u.sig, s); gl.uniform1i(u.R, R); });
  }
  function lblur(inp, out, dx, dy, sigPx, thr) {   // sigma in texels of inp
    const sig = Math.max(0.3, sigPx), stp = Math.max(1, sig / 8), R = Math.min(24, Math.ceil(3 * sig / stp));
    pass(P.lblur, out, u => { bind(u, "t", 0, inp.t); gl.uniform2f(u.dir, dx / inp.w, dy / inp.h); gl.uniform1f(u.sig, sig); gl.uniform1f(u.stp, stp); gl.uniform1f(u.thr, thr || 0); gl.uniform1i(u.R, R); });
  }

  // ---- film helpers (the old page's, reading the look instead of S)
  function interp1(a, x) { const n = a.length; let t = (x + 3.5) / 7 * (n - 1); t = Math.max(0, Math.min(n - 1.001, t)); const i = Math.floor(t), f = t - i; return a[i] * (1 - f) + a[i + 1] * f; }
  function tri(a) {
    const N = 33, p = a.map(v => Math.max(0, Math.min(1, v)) * (N - 1)), i0 = p.map(v => Math.min(N - 2, Math.floor(v))), f = p.map((v, k) => v - i0[k]), o = [0, 0, 0];
    for (let z = 0; z < 2; z++) for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) { const w = (x ? f[0] : 1 - f[0]) * (y ? f[1] : 1 - f[1]) * (z ? f[2] : 1 - f[2]), j = (((i0[2] + z) * N + i0[1] + y) * N + i0[0] + x) * 3; for (let c = 0; c < 3; c++) o[c] += w * N2P[j + c]; }
    return o;
  }
  function lnLights(st, S) {
    const le = (S.comp ? S.stops : 0) * 0.30103 + S.push * 0.1204; const m = interp1(st.mean_f32, le) * (1 + 0.15 * S.push);
    const A = m / (1 + st.dir_beta * m), lnP = tri([A / 5, A / 5, A / 5]), pts = [S.pR, S.pG, S.pB];
    return [0, 1, 2].map(c => st.logP_aim[c] * LN10 - lnP[c] + (pts[c] + S.dens) * 0.025 * LN10);
  }
  for (const k in D.stocks) { const st = D.stocks[k]; if (typeof st.mean_f32 === "string") st.mean_f32 = new Float32Array(b64(st.mean_f32)); }
  // weave and flicker from the frame number: the old page's smoothed random walk, made repeatable
  const rnd = (n, k) => { let h = (Math.imul(n | 0, 374761393) + Math.imul(k, 668265263)) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16; return (h >>> 0) / 4294967295 * 2 - 1; };
  function shake(frame) {
    if (frame === null || frame === undefined) return [0, 0, 0];
    let x = 0, y = 0, f = 0; for (let j = 30; j >= 0; j--) { const n = frame - j; x = 0.85 * x + 0.15 * rnd(n, 1); y = 0.85 * y + 0.15 * rnd(n, 2) * 0.5; f = 0.8 * f + 0.2 * rnd(n, 3); }
    return [x, y, f];
  }

  // ---- source upload
  function dims(el) {
    if (!el) return [0, 0];
    if (typeof VideoFrame !== "undefined" && el instanceof VideoFrame) return [el.displayWidth, el.displayHeight];
    if (el.videoWidth !== undefined) return [el.videoWidth, el.videoHeight];
    if (el.naturalWidth !== undefined) return [el.naturalWidth, el.naturalHeight];
    return [el.width | 0, el.height | 0];
  }
  function upload(tex, el, mip) {
    gl.bindTexture(gl.TEXTURE_2D, tex); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, el);
    if (mip) { gl.generateMipmap(gl.TEXTURE_2D); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  }
  const isVideo = el => el && el.videoWidth !== undefined && typeof el.play === "function";
  let vidStamp = -1;
  function refreshSource() {
    if (!srcEl || !isVideo(srcEl)) return;
    if (srcEl.readyState < 2) return;
    const stamp = srcEl.currentTime + (srcEl.paused ? 0 : performance.now() * 1e-9);
    if (stamp === vidStamp && srcEl.paused) return;
    vidStamp = stamp; upload(inTex, srcEl, true); srcVer++;
  }
  function refreshMattes() {
    for (const m of mattes.values()) if (isVideo(m.el) && m.el.readyState >= 2 && m.el.currentTime !== m.stamp) { m.stamp = m.el.currentTime; upload(m.tex, m.el, true); m.ver++; }
  }

  // ---- curves and luts
  function curveTexFor(R, L) {
    const key = JSON.stringify(L.grade.curves);
    if (R.curveKey === key && R.curveTex) return R.curveTex;
    const data = new Float32Array(256 * 4), cs = {};
    for (const c of CURVES) cs[c] = bakeCurve(L.grade.curves[c], 256);
    for (let i = 0; i < 256; i++) { data[i * 4] = cs.r[i]; data[i * 4 + 1] = cs.g[i]; data[i * 4 + 2] = cs.b[i]; data[i * 4 + 3] = cs.m[i]; }
    if (!R.curveTex) R.curveTex = tex2(256, 1, gl.RGBA16F, gl.RGBA, gl.FLOAT, data);
    else { gl.bindTexture(gl.TEXTURE_2D, R.curveTex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 256, 1, 0, gl.RGBA, gl.FLOAT, data); }
    R.curveKey = key; return R.curveTex;
  }
  const straightCurves = L => CURVES.every(c => { const p = L.grade.curves[c]; return p.length === 2 && p[0][0] === 0 && p[0][1] === 0 && p[1][0] === 1 && p[1][1] === 1; });
  const lutOf = L => (!idle(L, "lut") && luts.get(L.lut.id)) || null;

  // ---- what each stage needs
  function plan(L, bake) {
    const lut = lutOf(L), film = L.film.on;
    const lens = !bake && !idle(L, "lens"), camera = !idle(L, "camera");
    const lutFirst = !!(lut && L.lut.where === "first"), lutLast = !!(lut && L.lut.where === "last");
    const things = !bake && !idle(L, "things");
    const pre = lutFirst || camera || lens;
    return { lut, film, lens, camera, lutFirst, lutLast, things, pre };
  }

  // stage 5's mattes for this rig (also wanted by the matte view)
  function runMattes(R, L, src) {
    const mw = Math.max(16, Math.round(R.W / 4)), mh = Math.max(8, Math.round(mw * R.H / R.W));
    const A = need(R, "m1", mw, mh), B = need(R, "m2", mw, mh);
    const kinds = [0, 0, 0, 0], key = new Float32Array(16), rng = new Float32Array(16), shp = new Float32Array(16), shq = new Float32Array(12), sig = [0, 0, 0, 0], inv = [0, 0, 0, 0];
    const masks = [null, null, null, null];
    L.things.slice(0, 4).forEach((t, i) => {
      if (!t.on) return;
      if (t.kind === "area") kinds[i] = 2;
      else if (t.kind === "mask" || t.kind === "depth") { const m = mattes.get(t.id); if (m) { kinds[i] = 3; masks[i] = m.tex; } }
      else if (t.key) { kinds[i] = 1; key.set([t.key.h, t.key.hw, t.key.soft, 0], i * 4); rng.set([t.key.s0, t.key.s1, t.key.l0, t.key.l1], i * 4); }
      if (t.shape) { shp.set([t.shape.cx, t.shape.cy, t.shape.rx, t.shape.ry], i * 4); shq.set([t.shape.rot, t.shape.soft, 1], i * 3); }
      if (kinds[i] === 2 && !t.shape) shq.set([0, 0, 0], i * 3);
      sig[i] = 0.5 + t.feather * 0.03 * mw; inv[i] = t.invert && kinds[i] ? 1 : 0;
    });
    pass(P.matte, A, u => {
      bind(u, "tIn", 0, src); for (let i = 0; i < 4; i++) bind(u, "tK" + i, 1 + i, masks[i] || T.black);
      gl.uniform1iv(u.uKind, kinds); gl.uniform4fv(u.uKey, key); gl.uniform4fv(u.uRng, rng); gl.uniform4fv(u.uShp, shp); gl.uniform3fv(u.uShq, shq); gl.uniform2f(u.uSz, R.W, R.H);
    });
    const smax = Math.max(...sig), stp = Math.max(1, 3 * smax / 40), Rr = Math.min(40, Math.ceil(3 * smax / stp));  // wide feathers: spaced taps, never cut short
    pass(P.mblur, B, u => { bind(u, "t", 0, A.t); gl.uniform2f(u.dir, 1 / mw, 0); gl.uniform4fv(u.sig, sig); gl.uniform4f(u.inv, 0, 0, 0, 0); gl.uniform1i(u.R, Rr); gl.uniform1f(u.stp, stp); });
    pass(P.mblur, A, u => { bind(u, "t", 0, B.t); gl.uniform2f(u.dir, 0, 1 / mh); gl.uniform4fv(u.sig, sig); gl.uniform4fv(u.inv, inv); gl.uniform1i(u.R, Rr); gl.uniform1f(u.stp, stp); });
    R.matteOk = true;
    return A;
  }

  // The whole chain for one rig. src: the source texture (code values, bottom row first). Leaves the result (code values) in R.t.O.
  function runChain(R, L, src, seed, frame, opt = {}) {
    const W = R.W, H = R.H, pl = plan(L, opt.bake), F = L.film;
    const [wx, wy, fl] = F.on && !opt.bake && opt.shake !== false ? shake(frame) : [0, 0, 0];
    const wuv = [wx * F.weave * 0.0025, wy * F.weave * 0.0025];
    let lightTex = null, inMode = 0, shK = 0;
    if (pl.pre) {
      const Lt = need(R, "L", W, H);
      const t = L.camera.temp / 100, g = L.camera.tint / 100;
      const wb = [Math.pow(2, 0.32 * t + 0.10 * g), Math.pow(2, -0.18 * g), Math.pow(2, -0.42 * t + 0.10 * g)];
      const y = wb[0] * 0.2126 + wb[1] * 0.7152 + wb[2] * 0.0722;
      const prePass = (out, inp) => pass(P.pre, out, u => {
        bind(u, "tIn", 0, inp); bind(u, "tLut", 1, pl.lutFirst ? pl.lut.tex : T.zero3, gl.TEXTURE_3D);
        gl.uniform1i(u.uLutOn, pl.lutFirst ? 1 : 0); gl.uniform1f(u.uLutA, L.lut.amount / 100); gl.uniform1f(u.uLutN, pl.lutFirst ? pl.lut.size : 2);
        gl.uniform1f(u.uHi, F.on ? F.hi : 0); gl.uniform1f(u.uGain, Math.pow(2, L.camera.exposure)); gl.uniform2fv(u.uWv, wuv);
        gl.uniform3f(u.uWB, wb[0] / y, wb[1] / y, wb[2] / y);
      });
      prePass(Lt, src);
      lightTex = Lt;
      if (pl.lens) {
        // glow, mist and streak start from a quarter-size copy. A small rig (a thumbnail) builds that copy at the big picture's
        // size (opt.lensBase), so what counts as "bright" is judged on the same detail as on the screen.
        let base = Lt, BW = W, BH = H; const lb = opt.lensBase;
        if (lb && lb.W > W) { BW = lb.W; BH = lb.H; base = need(R, "Lb", BW, BH); prePass(base, lb.tex); }
        const Ln = L.lens, qw = Math.ceil(BW / 4), qh = Math.ceil(BH / 4), q = need(R, "lq", qw, qh), tmp = need(R, "lt", qw, qh);
        pass(P.qdown, q, u => { bind(u, "t", 0, base.t); gl.uniform2f(u.px, 1 / BW, 1 / BH); });
        let G = null, M = null, S = null;
        if (Ln.glow > 0 || Ln.mist > 0) { G = need(R, "lg", qw, qh); const s = (0.003 + 0.045 * Ln.glowSize / 100) * qw; lblur(q, tmp, 1, 0, s, 0.45); lblur(tmp, G, 0, 1, s, 0); }
        if (Ln.mist > 0) { M = need(R, "lm", qw, qh); const s = 0.02 * qw; lblur(q, tmp, 1, 0, s, 0); lblur(tmp, M, 0, 1, s, 0); }
        if (Ln.streak > 0) { S = need(R, "ls", qw, qh); lblur(q, tmp, 0, 1, 0.6, 0.6); lblur(tmp, S, 1, 0, 0.08 * qw, 0); }
        const L2 = need(R, "L2", W, H);
        pass(P.lens, L2, u => {
          bind(u, "tL", 0, Lt.t); bind(u, "tG", 1, G ? G.t : T.zero); bind(u, "tM", 2, M ? M.t : T.zero); bind(u, "tS", 3, S ? S.t : T.zero);
          gl.uniform2f(u.px, 1 / W, 1 / H); const a = Math.max(W, H);
          // asp scales the offset from the centre so that r = 1 at the corners
          const n = Math.hypot(W / a, H / a); gl.uniform2f(u.asp, (W / a) / n * 2, (H / a) / n * 2);
          gl.uniform1f(u.uSoft, Ln.soft / 100); gl.uniform1f(u.uSoftR, (0.5 + Ln.soft / 100) * W / REF_W); gl.uniform1f(u.uFr, Ln.fringe / 100);
          gl.uniform1f(u.uGlow, Ln.glow / 100); gl.uniform1f(u.uMist, Ln.mist / 100); gl.uniform1f(u.uStreak, Ln.streak / 100);
          gl.uniform1f(u.uVig, Ln.vignette / 100); gl.uniform1f(u.uVigS, Ln.vignetteSize / 100);
        });
        lightTex = L2;
      }
      inMode = 1;
      const head = Math.pow(2, Math.max(0, L.camera.exposure)) * (1 + (pl.lens ? L.lens.glow / 100 * 0.6 + L.lens.mist / 100 * 0.3 + L.lens.streak / 100 * 0.5 : 0));
      shK = Math.max(0, Math.min(1, Math.log2(head)));
    }
    let filmOut = null;
    if (F.on) {
      const st = D.stocks[F.stock], pitch = FORMATS[F.format][1] * 1000 / Math.max(W, 1);
      const E = need(R, "E", W, H), A = need(R, "A", W, H), B = need(R, "B", W, H), C = need(R, "C", W, H);
      const qw = Math.ceil(W / 4), qh = Math.ceil(H / 4), q1 = need(R, "q1", qw, qh), q2 = need(R, "q2", qw, qh);
      const gain = Math.pow(2, F.stops + fl * F.flicker * 0.12);
      if (lightTex) pass(P.expoL, E, u => { bind(u, "tIn", 0, lightTex.t); bind(u, "tL", 1, T.expo, gl.TEXTURE_3D); gl.uniform1f(u.uGain, gain); });
      else pass(P.expo, E, u => { bind(u, "tIn", 0, src); bind(u, "tL", 1, T.expo, gl.TEXTURE_3D); gl.uniform1f(u.uGain, gain); gl.uniform1f(u.uHi, F.hi); gl.uniform2fv(u.uWv, wuv); });
      if (opt.bake) {
        // colour only: no grain, no halation, no neighbours (a flat field of each colour)
        pass(P.grain, A, u => { bind(u, "tE", 0, E.t); bind(u, "tH", 1, T.zero); bind(u, "tMV", 2, st.tMV); gl.uniform3f(u.uHal, 0, 0, 0);
          gl.uniform1f(u.uArea, pitch * pitch); gl.uniform1f(u.uPush, F.push); gl.uniform1f(u.uGrain, 0); gl.uniform1ui(u.uSeed, 1); });
        pass(P.fin, E, u => finU(u, A, A, st, F));
      } else {
        pass(P.down, q1, u => { bind(u, "t", 0, E.t); gl.uniform2f(u.px, 1 / W, 1 / H); });
        blur(q1, q2, q1, [st.hal_sigma_um[0], st.hal_sigma_um[1], 1], pitch, W / q1.w);
        pass(P.grain, A, u => { bind(u, "tE", 0, E.t); bind(u, "tH", 1, q1.t); bind(u, "tMV", 2, st.tMV); gl.uniform3fv(u.uHal, st.halation.map(v => v * F.hal));
          gl.uniform1f(u.uArea, pitch * pitch); gl.uniform1f(u.uPush, F.push); gl.uniform1f(u.uGrain, F.grain); gl.uniform1ui(u.uSeed, seed >>> 0); });
        const cl = st.scatter_um.map(s => Math.sqrt(s * s + st.cloud_um * st.cloud_um));
        blur(A, B, C, cl, pitch);
        blur(C, B, A, [st.dir_sigma_um, st.dir_sigma_um, st.dir_sigma_um], pitch);
        pass(P.fin, E, u => finU(u, C, A, st, F));
      }
      filmOut = E; inMode = 2;
    }
    // mattes
    let mat = null;
    if (pl.things || (opt.wantMatte)) mat = runMattes(R, L, src);
    const O = need(R, "O", W, H);
    const G = L.grade, gradeOn = !gradeIdle(L);
    pass(P.post, O, u => {
      bind(u, "tIn", 0, filmOut ? filmOut.t : lightTex ? lightTex.t : src); bind(u, "tSrc", 1, src);
      bind(u, "tCurve", 2, straightCurves(L) ? T.zero : curveTexFor(R, L)); bind(u, "tMat", 3, mat ? mat.t : T.zero);
      bind(u, "tLut", 4, pl.lutLast ? pl.lut.tex : T.zero3, gl.TEXTURE_3D);
      gl.uniform1i(u.uIn, inMode); gl.uniform1f(u.uShK, shK);
      gl.uniform1i(u.uGrade, gradeOn ? 1 : 0); gl.uniform1i(u.uCurves, straightCurves(L) ? 0 : 1);
      gl.uniform1i(u.uLutOn, pl.lutLast ? 1 : 0); gl.uniform1f(u.uLutA, L.lut.amount / 100); gl.uniform1f(u.uLutN, pl.lutLast ? pl.lut.size : 2);
      gl.uniform1f(u.uAmount, L.amount / 100); gl.uniform1f(u.uNoise, opt.bake ? 0 : G.noise / 100 * W / REF_W); gl.uniform1ui(u.uSeed, seed >>> 0);
      gl.uniform4f(u.uTone, G.contrast / 100, G.blacks / 100, G.shadows / 100, G.whites / 100); gl.uniform1f(u.uHighs, G.highlights / 100);
      gl.uniform1f(u.uSat, G.sat / 100); gl.uniform1f(u.uVib, G.vibrance / 100); gl.uniform1f(u.uBal, G.wheelBalance / 100);
      const wh = []; for (const w of ["shadows", "mids", "highs"]) { const x = G.wheels[w]; wh.push(x.h * Math.PI / 180, x.a / 100, x.l / 100); }
      gl.uniform3fv(u.uWh, wh);
      const bd = [], bc = []; for (const [b, h] of BANDS) { const x = G.bands[b]; bd.push(x.h / 100, x.s / 100, x.l / 100); bc.push(h); }
      gl.uniform3fv(u.uBand, bd); gl.uniform1fv(u.uBandC, bc);
      gl.uniform1f(u.uMono, G.mono / 100); gl.uniform1f(u.uTwo, G.twoStrip / 100);
      let mw = [G.monoR, G.monoG, G.monoB], ms = mw[0] + mw[1] + mw[2]; if (Math.abs(ms) < 5) ms = 5 * Math.sign(ms || 1); gl.uniform3f(u.uMonoW, mw[0] / ms, mw[1] / ms, mw[2] / ms);
      // things
      const on = [0, 0, 0, 0], ta = new Float32Array(16), tb = new Float32Array(8);
      if (mat && pl.things) L.things.slice(0, 4).forEach((t, i) => { if (!t.on) return; on[i] = 1; const a = t.adj; ta.set([a.exposure, a.contrast / 100, a.temp / 100, a.tint / 100], i * 4); tb.set([a.sat / 100, a.hue], i * 2); });
      gl.uniform1i(u.uNthing, on.some(Boolean) ? 1 : 0); gl.uniform1iv(u.uTOn, on); gl.uniform4fv(u.uTA, ta); gl.uniform2fv(u.uTB, tb);
      // bars
      let bx = 1, by = 1; if (L.frame.bars !== "none" && !opt.bake) { const r = parseFloat(L.frame.bars), pr = W / H; if (r > pr) by = pr / r; else bx = r / pr; }
      gl.uniform2f(u.uBars, bx, by); gl.uniform2f(u.uSz, W, H);
    });
    R.lastMatte = mat;
    return O;
  }
  function finU(u, Dt, Bt, st, S) {
    bind(u, "tD", 0, Dt.t); bind(u, "tB", 1, Bt.t); bind(u, "tPC", 2, st.tPC); bind(u, "tN2P", 3, T.n2p, gl.TEXTURE_3D); bind(u, "tPJ", 4, T.proj, gl.TEXTURE_3D); bind(u, "tNG", 5, T.neg, gl.TEXTURE_3D);
    gl.uniformMatrix3fv(u.uW, true, D.dir_W.flat()); gl.uniformMatrix3fv(u.uKp, true, D.K_proj.flat()); gl.uniformMatrix3fv(u.uKn, true, D.K_neg.flat());
    gl.uniform1f(u.uBeta, st.dir_beta); gl.uniform1f(u.uBleach, S.bleach); gl.uniform1f(u.uDisp, 1.5); gl.uniform3fv(u.uLnL, lnLights(st, S)); gl.uniform1i(u.uNeg, 0);
  }

  // ---- the canvas
  const dpr = () => Math.min((typeof devicePixelRatio !== "undefined" && devicePixelRatio) || 1, 2);
  function fitCanvas() {
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    if (cw > 0 && ch > 0) { const w = Math.round(cw * dpr()), h = Math.round(ch * dpr()); if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; } }
  }
  // rectangles in device pixels, origin top left: {x, y, w, h} of the after picture and of the before picture (side by side)
  function layout() {
    const cw = canvas.width, ch = canvas.height; if (!main) return null;
    const W = main.W, H = main.H;
    const one = (x0, w0) => {
      let s = view.zoom === "fit" ? Math.min(w0 / W, ch / H) : +view.zoom;
      const iw = W * s, ih = H * s; let x = x0 + (w0 - iw) / 2, y = (ch - ih) / 2;
      if (view.zoom !== "fit") { x = x0 + w0 / 2 - view.cx * iw; y = ch / 2 - view.cy * ih; }
      return { x, y, w: iw, h: ih, s };
    };
    if (view.mode === "side") { const h = cw / 2; return { after: one(h, h), before: one(0, h), half: h }; }
    const a = one(0, cw); return { after: a, before: a, half: cw };
  }
  function draw() {
    fitCanvas();
    const bg = view.bg;
    if (!main || !main.t.O) { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, canvas.width, canvas.height); gl.clearColor(bg[0], bg[1], bg[2], 1); gl.clear(gl.COLOR_BUFFER_BIT); return; }
    const lay = layout(), ch = canvas.height;
    const gl4 = r => [r.x, ch - r.y - r.h, r.w, r.h];  // to GL (origin bottom left)
    const mch = view.matte >= 0 && view.matte < 4 && main.lastMatte ? view.matte : -1;
    pass(P.disp, null, u => {
      bind(u, "tA", 0, main.t.O.t); bind(u, "tB", 1, inTex); bind(u, "tMat", 2, mch >= 0 ? main.lastMatte.t : T.zero);
      gl.uniform4fv(u.xfA, gl4(lay.after)); gl.uniform4fv(u.xfB, gl4(lay.before)); gl.uniform2f(u.cs, canvas.width, canvas.height);
      gl.uniform2f(u.isz, main.W, main.H); gl.uniform2f(u.bsz, srcW, srcH);
      gl.uniform1f(u.splitX, lay.after.x + view.split * lay.after.w); gl.uniform1f(u.halfX, lay.half);
      gl.uniform1i(u.mode, { wipe: 0, side: 1, after: 2, before: 3 }[view.mode] || 0);
      gl.uniform1i(u.near, view.zoom !== "fit" && lay.after.s >= 1 ? 1 : 0); gl.uniform1i(u.mch, mch); gl.uniform1i(u.line, view.line ? 1 : 0);
      gl.uniform3f(u.bg, bg[0], bg[1], bg[2]);
    });
  }

  // ---- read back
  function readPack(tex, inW, inH, ow, oh) {
    const out = fbo(ow, oh, true);
    const N = Math.max(1, Math.min(8, Math.ceil(Math.max(inW / ow, inH / oh))));
    pass(P.pack, out, u => { bind(u, "t", 0, tex); gl.uniform2f(u.osz, ow, oh); gl.uniform2f(u.crop, 1, 1); gl.uniform4f(u.rm, 1, 0, 0, 1); gl.uniform1i(u.N, N); gl.uniform1i(u.flip, 1); });
    const px = new Uint8ClampedArray(ow * oh * 4); gl.readPixels(0, 0, ow, oh, gl.RGBA, gl.UNSIGNED_BYTE, px); freeT(out); return px;
  }
  async function toPng(px, w, h) {
    if (typeof OffscreenCanvas !== "undefined") { const c = new OffscreenCanvas(w, h); c.getContext("2d").putImageData(new ImageData(px, w, h), 0, 0); return c.convertToBlob({ type: "image/png" }); }
    const c = document.createElement("canvas"); c.width = w; c.height = h; c.getContext("2d").putImageData(new ImageData(px, w, h), 0, 0);
    return new Promise(r => c.toBlob(r, "image/png"));
  }
  function seedOf(opts) { return opts && opts.still ? 1 : opts && Number.isFinite(opts.frame) ? ((opts.frame | 0) + 2) >>> 0 : 1; }

  const mainSrc = () => srcFor(main, inTex, srcW, srcH);
  // The screen shows a clip through the <video> element, Save video through WebCodecs. The browser may read the same clip's
  // colours with two different matrices there (measured in headless Chrome: the element as BT.601, WebCodecs as BT.709,
  // whatever the clip's tags say), which tints the saved file against the screen. engine.previewColorSpace() says how the
  // screen read the clip, so save.js can label each decoded frame the same way before it comes here.
  function previewColorSpace() {
    if (!isVideo(srcEl) || srcEl.readyState < 2 || typeof VideoFrame === "undefined") return null;
    try { const f = new VideoFrame(srcEl); const c = f.colorSpace; const cs = { primaries: c.primaries, transfer: c.transfer, matrix: c.matrix, fullRange: c.fullRange }; f.close(); return cs.matrix ? cs : null; } catch (e) { return null; }
  }
  const lensBase = () => main ? { W: main.W, H: main.H, tex: inTex } : null;
  const busy = () => plainError("The graphics card is starting again after a reset. Try again in a moment.");
  function makeLut3(table) {
    const n = table.size, t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_3D, t);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, n, n, n, 0, gl.RGB, gl.FLOAT, table.data instanceof Float32Array ? table.data.subarray(0, n * n * n * 3) : new Float32Array(table.data).subarray(0, n * n * n * 3));
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, p, gl.LINEAR);
    for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE);
    return t;
  }
  function makeMatteTex(m) { m.tex = tex2(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); m.stamp = -1; try { if (!isVideo(m.el) || m.el.readyState >= 2) upload(m.tex, m.el, true); } catch (e) { } m.ver++; }

  // ---- losing the graphics card (driver reset, too many pages with WebGL, sleep). Everything on the card is gone; the engine
  // makes it all again from what it kept (film tables, colour tables, source, mattes, look, view) and draws, with nothing to do
  // for the page. A Save video that was running stops with a plain error. The canvas gets "engine-lost" / "engine-restored" events.
  let lost = false, lastOpts = {}, restores = 0;
  function onLost(e) { e.preventDefault(); lost = true; chainKey = ""; try { canvas.dispatchEvent(new CustomEvent("engine-lost")); } catch (x) { } }
  function onRestored() {
    if (disposed) return;
    try {
      gl.getExtension("EXT_color_buffer_float"); gl.getExtension("OES_texture_float_linear");
      buildGL();
      if (main) main = rig(main.W, main.H);           // the old targets died with the old context: forget them, do not delete
      thumbRig = null; if (exp) exp.lost = true;
      inTex = null;
      if (srcEl) { inTex = tex2(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); try { if (!isVideo(srcEl) || srcEl.readyState >= 2) upload(inTex, srcEl, true); } catch (e) { } vidStamp = -1; srcVer++; }
      for (const l of luts.values()) l.tex = makeLut3(l.table);
      for (const m of mattes.values()) makeMatteTex(m);
      lost = false; chainKey = ""; lookVer++; restores++;
      engine.render(lastOpts);
      try { canvas.dispatchEvent(new CustomEvent("engine-restored")); } catch (x) { }
    } catch (e) { console.error("engine: could not start again after the graphics card was reset", e); }
  }
  canvas.addEventListener("webglcontextlost", onLost, false);
  canvas.addEventListener("webglcontextrestored", onRestored, false);

  const engine = {
    get info() { return { width: main ? main.W : 0, height: main ? main.H : 0, maxTexture, renderer, lost, restores }; },
    get view() { return JSON.parse(JSON.stringify(view)); },
    previewColorSpace,

    setSource(src, opts = {}) {
      if (disposed) return { width: 0, height: 0 };
      if (!src) { srcEl = null; srcW = srcH = 0; if (!lost) freeRig(main); main = null; chainKey = ""; return { width: 0, height: 0 }; }
      const [sw, sh] = dims(src);
      if (!sw || !sh) throw plainError("This picture has no size yet, so it cannot be shown.");
      srcEl = src; srcW = sw; srcH = sh; srcVer++; vidStamp = -1;
      maxW = opts.maxWidth === undefined ? 1920 : +opts.maxWidth || 0;
      if (!lost) {
        if (!inTex) inTex = tex2(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
        if (!isVideo(src) || src.readyState >= 2) upload(inTex, src, true);
      }
      let sc = maxW > 0 ? Math.min(1, maxW / sw) : 1; sc = Math.min(sc, maxTexture / sw, maxTexture / sh);
      const W = Math.max(2, Math.round(sw * sc)), H = Math.max(2, Math.round(sh * sc));
      if (!main || main.W !== W || main.H !== H) { if (!lost) freeRig(main); main = rig(W, H); }
      chainKey = "";
      return { width: W, height: H };
    },
    setLook(L) { look = L && L.v !== undefined && L.film && L.grade ? L : normalize(L); lookVer++; },
    setLut(id, table) {
      const old = luts.get(id); if (old) { if (!lost) gl.deleteTexture(old.tex); luts.delete(id); }
      if (table && table.size >= 2 && table.data && table.data.length >= table.size ** 3 * 3)
        luts.set(id, { tex: lost ? null : makeLut3(table), size: table.size, table });   // the table is kept to rebuild after a reset
      lookVer++;
    },
    setMatteSource(id, src) {
      const old = mattes.get(id); if (old) { if (!lost) gl.deleteTexture(old.tex); mattes.delete(id); }
      if (src) { const m = { el: src, tex: null, stamp: -1, ver: 0 }; if (!lost) makeMatteTex(m); mattes.set(id, m); }
      lookVer++;
    },
    setView(v = {}) {
      const n = Object.assign({}, view);
      if (["wipe", "side", "after", "before"].includes(v.mode)) n.mode = v.mode;
      if (Number.isFinite(+v.split) && v.split !== null) n.split = Math.max(0, Math.min(1, +v.split));
      if (v.zoom === "fit") n.zoom = "fit"; else if (Number.isFinite(+v.zoom) && +v.zoom > 0 && v.zoom !== null) n.zoom = Math.max(0.05, Math.min(32, +v.zoom));
      if (Number.isFinite(+v.cx) && v.cx !== null) n.cx = Math.max(0, Math.min(1, +v.cx));
      if (Number.isFinite(+v.cy) && v.cy !== null) n.cy = Math.max(0, Math.min(1, +v.cy));
      if (Number.isInteger(v.matte)) n.matte = v.matte;
      if (Array.isArray(v.bg) && v.bg.length >= 3) { const big = v.bg.some(x => x > 1); n.bg = v.bg.slice(0, 3).map(x => +x / (big ? 255 : 1)); }
      if (v.line !== undefined) n.line = !!v.line;
      view = n;
    },
    imageRect() {
      fitCanvas();
      const lay = layout(), k = 1 / dpr();
      if (!lay) return { x: 0, y: 0, w: 0, h: 0 };
      const css = r => ({ x: r.x * k, y: r.y * k, w: r.w * k, h: r.h * k });
      const r = css(lay.after); if (view.mode === "side") r.before = css(lay.before); return r;
    },
    render(opts = {}) {
      lastOpts = opts || {};
      if (disposed || lost) return;
      try {
        if (!srcEl || !main) { draw(); return; }
        refreshSource(); refreshMattes();
        const seed = seedOf(opts), frame = opts.still ? null : Number.isFinite(opts.frame) ? opts.frame : null;
        const wantMatte = view.matte >= 0;
        const key = [lookVer, seed, frame, srcVer, wantMatte, [...mattes.values()].map(m => m.ver).join(",")].join("|");
        if (key !== chainKey || !main.t.O) { runChain(main, look, mainSrc(), seed, frame, { wantMatte }); chainKey = key; lastSeed = seed; lastFrame = frame; }
        draw();
      } catch (e) { console.error("engine.render", e); }
    },
    async thumb(L, width = 240) {
      if (lost) throw busy();
      if (!srcEl || !main) throw plainError("There is no picture to make a thumbnail from.");
      const w = Math.max(16, Math.round(width)), h = Math.max(8, Math.round(w * main.H / main.W));
      if (!thumbRig || thumbRig.W !== w || thumbRig.H !== h) { freeRig(thumbRig); thumbRig = rig(w, h); }
      const O = runChain(thumbRig, normalize(L), srcFor(thumbRig, inTex, srcW, srcH), 1, null, { shake: false, lensBase: lensBase() });
      const px = readPack(O.t, w, h, w, h);
      return createImageBitmap(new ImageData(px, w, h));
    },
    async capture(opts = {}) {
      if (lost) throw busy();
      if (!srcEl || !main) throw plainError("There is no picture to save yet.");
      refreshSource();
      if (opts.before) {
        const w = opts.full ? srcW : main.W, h = opts.full ? srcH : main.H;
        return toPng(readPack(inTex, srcW, srcH, w, h), w, h);
      }
      if (opts.full && (srcW !== main.W || srcH !== main.H)) {
        const R = rig(srcW, srcH);
        try { const O = runChain(R, look, inTex, lastSeed, lastFrame, { shake: true }); const px = readPack(O.t, srcW, srcH, srcW, srcH); return await toPng(px, srcW, srcH); }
        finally { freeRig(R); chainKey = ""; }
      }
      const O = runChain(main, look, mainSrc(), lastSeed, lastFrame, { wantMatte: view.matte >= 0 }); chainKey = "";
      return toPng(readPack(O.t, main.W, main.H, main.W, main.H), main.W, main.H);
    },
    sample(width = 256) {
      if (lost || !srcEl || !main || !main.t.O) return { width: 0, height: 0, after: new Uint8ClampedArray(0), before: new Uint8ClampedArray(0) };
      const w = Math.max(1, Math.min(main.W, Math.round(width))), h = Math.max(1, Math.round(w * main.H / main.W));
      return { width: w, height: h, after: readPack(main.t.O.t, main.W, main.H, w, h), before: readPack(inTex, srcW, srcH, w, h) };
    },
    async bakeLut(L, size = 33) {
      if (lost) throw busy();
      const n = Math.max(2, Math.min(65, size | 0)), w = n * n, h = n, data = new Float32Array(w * h * 4);
      for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) { const j = (b * w + g * n + r) * 4; data[j] = r / (n - 1); data[j + 1] = g / (n - 1); data[j + 2] = b / (n - 1); data[j + 3] = 1; }
      const lat = tex2(w, h, gl.RGBA32F, gl.RGBA, gl.FLOAT, data, gl.NEAREST);
      const R = rig(w, h);
      try {
        const O = runChain(R, normalize(L), lat, 1, null, { bake: true });
        const out = new Float32Array(w * h * 4); gl.bindFramebuffer(gl.FRAMEBUFFER, O.f); gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, out);
        const res = new Float32Array(n * n * n * 3);
        for (let i = 0; i < n * n * n; i++) { res[i * 3] = out[i * 4]; res[i * 3 + 1] = out[i * 4 + 1]; res[i * 3 + 2] = out[i * 4 + 2]; }
        return { size: n, data: res };
      } finally { freeRig(R); gl.deleteTexture(lat); }
    },
    // Save video. An odd width or height loses its last column / row (video needs even sizes): the picture is cropped,
    // never stretched. The arrays returned by exportFrame are reused by the next call: copy them (or make a VideoFrame) at once.
    exportBegin(w, h) {
      if (lost) throw busy();
      engine.exportEnd();
      w = Math.max(2, w - (w % 2)); h = Math.max(2, h - (h % 2));
      if (w > maxTexture || h > maxTexture) throw plainError("This clip is too large for this graphics card.");
      const yw = Math.ceil(w / 4), cw = Math.ceil(w / 8), ch = h / 2, sy = yw * 4, sc = cw * 4;
      exp = { R: rig(w, h), tex: tex2(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)), w, h,
        y: fbo(yw, h, true), c: fbo(cw, ch, true), sy, sc, oU: sy * h, oV: sy * h + sc * ch, buf: new Uint8Array(sy * h + 2 * sc * ch) };
      return { width: w, height: h };
    },
    // opts.turn: [a, b, c, d] of the clip's display matrix when it is stored sideways (exportBegin gets the size as shown).
    exportFrame(src, L, frame, opts = {}) {
      if (!exp) throw new Error("exportBegin was not called");
      if (lost || exp.lost) throw plainError("The graphics card was reset while saving, so the video was not finished. Please save it again.");
      upload(exp.tex, src, false);
      let [sw, sh] = dims(src); const rm = opts.turn || null; if (rm && rm[0] === 0) [sw, sh] = [sh, sw];
      const Lk = normalize(L), seed = ((frame | 0) + 2) >>> 0;
      const O = runChain(exp.R, Lk, srcFor(exp.R, exp.tex, sw, sh, true, rm), seed, frame | 0, { shake: true });
      const run = (out, plane, off) => { pass(P.yuv, out, u => { bind(u, "tF", 0, O.t); gl.uniform1i(u.plane, plane); gl.uniform2i(u.sz, exp.w, exp.h); });
        gl.readPixels(0, 0, out.w, out.h, gl.RGBA, gl.UNSIGNED_BYTE, exp.buf, off); };
      run(exp.y, 0, 0); run(exp.c, 1, exp.oU); run(exp.c, 2, exp.oV);
      if (gl.isContextLost()) throw plainError("The graphics card was reset while saving, so the video was not finished. Please save it again.");
      const b = exp.buf;
      return { y: b.subarray(0, exp.oU), u: b.subarray(exp.oU, exp.oV), v: b.subarray(exp.oV), strideY: exp.sy, strideC: exp.sc,
        width: exp.w, height: exp.h, buffer: b, layout: [{ offset: 0, stride: exp.sy }, { offset: exp.oU, stride: exp.sc }, { offset: exp.oV, stride: exp.sc }] };
    },
    exportEnd() {
      if (!exp) return;
      if (!exp.lost && !lost) { freeRig(exp.R); gl.deleteTexture(exp.tex); freeT(exp.y); freeT(exp.c); }
      exp = null; chainKey = "";
    },
    dispose() {
      if (disposed) return; engine.exportEnd();
      canvas.removeEventListener("webglcontextlost", onLost); canvas.removeEventListener("webglcontextrestored", onRestored);
      if (!lost) {
        freeRig(main); freeRig(thumbRig);
        for (const l of luts.values()) gl.deleteTexture(l.tex);
        for (const m of mattes.values()) gl.deleteTexture(m.tex);
        if (inTex) gl.deleteTexture(inTex);
        for (const k of ["expo", "n2p", "proj", "neg", "zero", "zero3", "black"]) gl.deleteTexture(T[k]);
        for (const k in D.stocks) { gl.deleteTexture(D.stocks[k].tMV); gl.deleteTexture(D.stocks[k].tPC); }
        for (const k in P) gl.deleteProgram(P[k].p);
        gl.deleteBuffer(vb); gl.deleteVertexArray(vao);
      }
      main = thumbRig = null; luts.clear(); mattes.clear(); inTex = null; disposed = true; srcEl = null;
    },
  };
  draw();
  return engine;
}
