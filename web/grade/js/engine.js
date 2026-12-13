// engine.js: the picture engine of the grade tool. WebGL2 with float targets. One ES module, no DOM beyond the canvas.
//
// ============================================================================================ THE FORMULAS
// Every control of a look (look.js) and what it does to each pixel. Names: c = sRGB code value 0..1 (what a file stores),
// lin(c) = linear light, enc() = back to code values. OKLab / OKLCh (Bjorn Ottosson 2020): L lightness 0..1 (mid grey 18% = 0.565),
// C chroma (0 grey, ~0.30 the strongest screen colours), h hue in degrees. "w" = a weight 0..1.
//
// STAGE ORDER: source -> 0 lut(first) -> 1 camera -> 1b relight -> 2a lens blur -> 2 lens -> 3 film | digital -> 4 grade
//              -> 4a near and far -> 5 parts -> 4b air (fog, haze; the film's grain and halation laid back over it) -> 6 lut(last)
//              -> 6b keep skin natural -> amount -> 7 bars        (the parts' mattes are made first, from the source)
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
// 1b relight (linear light) only when a part's relight is on (fog and haze moved to 4b in round 3).
//   relight (per part)       g = dot((p - c) / hs, L): p the pixel, c and hs the centre and half size of the part's box (the AI mask's
//                            box for that frame, else the picture), L = (cos dir, sin dir), dir 0 = light from the right, 90 = from above.
//                            k = smoothstep(-w, w, g), w = 0.1 + 0.9 soft/100;  y = x (1 + 1.2 amount/100 k)(1 - 0.75 dark/100 (1 - k))
//                            * WB(0.7 warm/100 k, 0);  x = mix(x, y, matte of the part). Soft light, no shadows are cast.
// 2 lens (in linear light)   soft:     x = mix(x, 3x3 binomial blur of radius (0.5 + soft/100) px, soft/100)
//                            fringe:   red sampled at centre + d*(1+k), blue at centre + d*(1-k), k = fringe/100 * 0.006 * r^2
//                                      (d = offset from the frame centre, r = 1 at the corners)
//                            glow:     x += glow/100 * 2.0 * G, G = gaussian blur (sigma = (0.003 + 0.045*glowSize/100) * width)
//                                      of the bright part of x: x * clamp((Y - 0.45)/0.29, 0, 1)^2
//                            mist:     x = x*(1 - 0.3m) + M*0.3m + G*0.5m + 0.012m,  m = mist/100,  M = blur of everything
//                                      (sigma 2% of width): haze everywhere, softer contrast, lifted blacks
//                            streak:   x += st^2 (3 - 2 st) * 2.6 * S * (1 - 0.85 x), st = streak/100, S = 0.5 + 1 + 1.5 of three horizontal blurs (sigma
//                                      1.1, 4.5 and 16% of width) of the small, nearly clipped lights only (skey, ssrc): thin blue lines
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
// 5 parts                    a part with a look of its own: the whole chain runs again with that look (its parts left out, the
//                            shot's bars and air kept), its six changes are laid on that, and the result is mixed in over the
//                            finished picture by the part's matte: inside the part, its look replaces the shot's look.
//                            Other parts: for each one that is on: matte m (below), rgb = mix(rgb, adjusted, m), adjusted =
//                            exposure: x 2^exposure; temp / tint: the camera's WB formula; then in OKLab: contrast as above,
//                            C *= 1 + sat/100, h += hue degrees.
//   (grade and things)       a colour pushed outside the screen's range (a channel below 0) loses chroma toward the grey of its
//                            own lightness until it fits, so hue and brightness hold instead of clipping into another colour.
//   matte (from the SOURCE, quarter size, so grain never moves it): key kinds (skin, sky, greens, key) in OKLCh of the source:
//                            hue: 1 - smoothstep(hw - e, hw + e, |h - key.h|), e = max(1, soft * hw * 0.5)
//                            strength C/0.25 between s0..s1, lightness L between l0..l1, both with edges of soft*0.1 + 0.005
//                            (an end at 0 or 1 is open). Times the oval when the thing has a shape: 1 - smoothstep(1 - soft, 1, r),
//                            r = elliptical radius in picture pixels (rx share of width, ry share of height, rot degrees).
//                            area = the oval only; mask (from a file or a video) = the red channel of the matte frame (white = inside);
//                            by distance (kind 4) = band of the farness d: smoothstep(near - e, near + e, d) * (1 - smoothstep(far - e,
//                            far + e, d)), e = 0.5 soft + 0.005 (an end at 0 or 1 is open). Size: half the working size when a part has
//                            an AI mask (quarter otherwise).
//                            feather: gaussian blur, sigma = 0.5 px + feather * 3% of the width. edge: m = m ^ (2 ^ (-1.5 edge))
//                            (looser takes more of the soft border, tighter less). invert: m = 1 - m (after the blur and the edge).
//   display                  after the grade the picture is coded back: c = enc(rgb)
//   curves                   c = curve_channel(curve_master(c)) per channel, curves baked with look.bakeCurve (256 samples)
//   noise                    c += noise/100 * W/1280 * 0.05 * (0.35 + 0.65 (1 - Y)^2) * (n0 + 0.35 (n1, n2, n3)), n = new each
//                            frame (per pixel; W/1280 keeps its strength the same once the picture is seen at one size)
// 4a near and far           with distances d: w = smoothstep(split - soft/2, split + soft/2, d); x = mix(near(x), far(x), w), near / far =
//                            a part's change (exposure, contrast, temp, tint, sat) with nf.near / nf.far. After the grade, before the parts.
// 4b air (round 3)           after the film's tone, the grade, near and far and the parts; in linear light. With film on, the film runs
//                            a second time without grain and halation (xc); the air works on xc and the grain and halation come
//                            back on top in code values: c = enc(air(G(xc))) + enc(G(x)) - enc(G(xc)), G = grade, near and far, parts.
//                            So a dark look cannot crush the fog and the grain lies over it.
//   thickness                s = fogStart/100; with d: u = clamp((d - s)/(1 - s), 0, 1), softened at the start (u < 0.25: 2u^2, then
//                            u - 0.125, over 0.875), f = fog/100 u (2 - u); without d: f = 0.6 fog/100.  tau = -ln(1 - 0.9 f)
//                            (exactly the old fog's share 0.9 f).  low fog: tau *= mix(1, a, height/100), a = exp(-6 (hz - y)) above
//                            the horizon hz = horizon/100 (y = 0 top), 1 + 0.6 (y - hz)/(1 - hz) below.  patches: tau *= mix(1,
//                            0.3 + 1.4 smoothstep(0.15, 0.85, n), patch/100), n = value noise at 3 and 9 cells per picture height,
//                            drifting with the frame number (time = frame / 24 s).  A person the AI found: tau, h *= 1 - matte.
//   fog                      x = x exp(-tau ext) + C (1 - exp(-tau ins)), ext = ins = (1 - 0.04 w, 1, 1 + 0.06 w), w = fogWarm/100
//                            C = 0.34 * the colour the look gives a light grey WB(0.8 w, 0) (camera, film, grade on a 4 x 4 rig, colour
//                            only), brought to luminance 0.34; plain grey WB when the look changes no colour. Toward the light:
//                            C *= 1 + toLight/100 2.5 exp(-|q - light|^2 / 0.18) (1.08, 1, 0.86), q in picture heights.
//   haze                     H = (0.279, 0.297, 0.324) * the look's tint; h = haze/100 * 0.6 * (0.15 + 0.85 d), without d: 0.45 haze/100
//                            x = x (1 - h) + H h      (lifts the far blacks, softens far contrast)
//   glow                     x += 6 glow/100 G dn, G = gaussian (sigma 2% of the width) of the bright part (Y > 0.45) of a quarter-size
//                            copy of xc; dn = max(1 - exp(-tau), h) (how thick the air is here, after keeping the person clear)
//   light rays               x += 2 shafts/100 S dn, S (half size) = mean of 48 samples from the pixel to the light point of the bright
//                            part near the light (weight exp(-r^2/0.18), far only with distances), times exp(-1.5 r)
//   backlight                x += 1.6 rim/100 mb (1 - m) d0 (0.3 + 0.7 smoothstep(-0.3, 0.7, facing)) C (1.25, 1, 0.7): m the layer's
//                            matte, mb the same blurred (sigma 12 px at 1280), d0 the air's thickness there, facing = the outward
//                            edge direction against the direction to the light point.
// 6 lut (where = last)       c = mix(c, LUT3D(c), lut.amount/100)
// 6b keep skin natural       w = skin weight of the SOURCE pixel (OKLCh: hue 55 +- 24, chroma 0.10..0.75 of 0.25, lightness 0.2..0.95, soft
//                            edges); c = mix(c, enc(OKLab(L of c, a b of the source)), w * skinKeep/100): the skin's colour comes back,
//                            the graded brightness stays.
//   amount                   c = mix(source c, c, amount/100)
// 7 bars                     black outside the centred rectangle of ratio frame.bars (never mixed by amount); an edge pixel
//                            is darkened by the share of it that falls outside
// ======================================================================================================
//
// API (see the SPEC, section 4): createEngine(canvas, {filmUrl, onProgress}) -> engine with setSource, setLook, setLut,
// setMatteSource, setView, view, imageRect, render, thumb, capture, sample, bakeLut, exportBegin / exportFrame / exportEnd,
// info, dispose. View coordinates: cx, cy are shares of the picture, (0, 0) = top left. zoom: "fit" or device pixels per picture pixel.

import { normalize, idle, bakeCurve, lightOn, partOn, partFilmOn, partLensOn, MAX_THINGS, FORMATS, BANDS, CURVES, WHEELS, PARAMS, THING_RANGE, getPath } from "./look.js";
const MAXP = Math.min(8, MAX_THINGS);   // parts the engine draws: four per matte texture, two textures

const GRADE_P = PARAMS.filter(p => p[0].startsWith("grade.") && p[0] !== "grade.skinKeep" && typeof p[1] === "number");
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
const WEAR = `
// print wear (owner, 10 Dec: processed, not laid on top). Each kind enters where it happens: a hair in the camera gate
// shades the negative's exposure (grain shader); dirt on the negative shades the printing light, so it prints bright; a
// scratch in the print's emulsion strips its dye layers from the top (magenta, then cyan, then yellow), so it shows green,
// yellow or white; a scratch on the print's base and dust on the print shade the projector's light (fin shader).
// Sizes are in microns ON THE FILM, so small film shows bigger dirt. Sizes, shapes and shares follow 12 135 specks, hairs and
// scratches measured on 35 mm film (Ivanova, Williamson, Henderson 2023, arXiv 2302.10004): about 3 specks to 1 irregular bit of
// dirt, then fibres, all soft at the edge and uneven over the frame. A slider makes them stronger, larger AND more.
// uWear: dust, scratch, hair 0..1. uWUm: microns per pixel. uWFr: frame.
uniform vec3 uWear;uniform vec2 uWSz;uniform float uWUm,uWFr;
float hs(vec3 p){p=fract(p*vec3(.1031,.1030,.0973));p+=dot(p,p.yxz+33.33);return fract((p.x+p.y)*p.z);}
float ns(vec2 p,float k){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(hs(vec3(i,k)),hs(vec3(i+vec2(1,0),k)),f.x),mix(hs(vec3(i+vec2(0,1),k)),hs(vec3(i+1.,k)),f.x),f.y);}
float n1(float t,float k){float i=floor(t),f=t-i;f=f*f*(3.-2.*f);return mix(hs(vec3(i,k,3.)),hs(vec3(i+1.,k,3.)),f);}
// one layer of specks: um = place on the film (microns), cell = one candidate per cell, r0 = usual core radius, dirt = irregular
float speck(vec2 um,float cell,float rate,float r0,float dirt,float k){vec2 c=floor(um/cell);float f=uWFr*1.618+k;
 rate*=0.15+1.7*ns(c*cell/3500.+uWFr*7.3,k+2.);if(hs(vec3(c,f))>rate)return 0.;
 vec2 at=(c+0.3+0.4*vec2(hs(vec3(c,f+1.)),hs(vec3(c,f+2.))))*cell;float b=hs(vec3(c,f+3.)),sz=0.55+0.45*uWear.x;
 float r=r0*sz*mix(0.65+0.7*b,0.45+0.8*b+2.6*b*b*b*b*b*b,dirt);float an=6.2832*hs(vec3(c,f+5.)),el=1.+dirt*(0.3+2.2*pow(hs(vec3(c,f+6.)),3.));
 vec2 d=mat2(cos(an),sin(an),-sin(an),cos(an))*(um-at);d.x/=el;if(dot(d,d)>9.*r*r+9.*uWUm*uWUm)return 0.;
 float L=length(d)*(1.+dirt*0.75*(ns(d/(r*0.7)+b*90.,k+4.)-0.5));
 float re=max(r,0.55*uWUm),cov=(r*r)/(re*re);                                            // smaller than a pixel: fainter, not bigger
 float op=0.12+0.88*pow(hs(vec3(c,f+9.)),mix(2.2,1.2,dirt));return op*cov*(1.-smoothstep(re*0.35,re*1.35,L));}
// distance (microns) from p to a fibre that starts at a, heads th, len long and bends as it goes
float fibre(vec2 p,vec2 a,float th,float len,float bend,vec3 k){float dm=1e9,w=0.;vec2 q=a;float st=len/16.;
 for(int i=0;i<16;i++){float t=float(i)/16.;w=0.6*w+bend*(hs(k+vec3(0.,float(i)*1.7,5.))-0.5);th+=w+bend*0.35*(hs(k+vec3(1.,2.,7.))-0.5);
  vec2 e=st*vec2(cos(th),sin(th)),v=p-q;dm=min(dm,length(v-e*clamp(dot(v,e)/dot(e,e),0.,1.)));q+=e;}return dm;}
float line(float d,float w,float soft){float we=max(w,0.5*uWUm);return (w/we)*(1.-smoothstep(we-soft-0.4*uWUm,we+soft+0.4*uWUm,d));}
// loose fibres that lay on the film for one frame: x on the negative (white), y on the print (dark)
vec2 fibres(vec2 um){vec2 o=vec2(0);if(uWear.z<=0.)return o;vec2 sz=uWSz*uWUm;
 for(int i=0;i<3;i++){float fi=float(i);vec3 k=vec3(uWFr,fi*3.+1.,21.);if(hs(k)>uWear.z*(0.16+0.3*uWear.z))continue;
  vec2 a=sz*vec2(hs(k+vec3(0.,0.,1.)),hs(k+vec3(0.,0.,2.)));float h=hs(k+vec3(0.,0.,3.)),len=(260.+1900.*h*h)*(0.7+0.3*uWear.z);
  if(distance(um,a)>len*1.05+60.)continue;float d=fibre(um,a,6.2832*hs(k+vec3(0.,0.,4.)),len,1.1,k);
  float t=line(d,5.+9.*hs(k+vec3(0.,0.,6.)),5.)*(0.3+0.7*uWear.z)*(0.45+0.55*hs(k+vec3(0.,0.,8.)));if(hs(k+vec3(0.,0.,7.))<0.5)o.x=max(o.x,t);else o.y=max(o.y,t);}
 return o;}
// dust: x = on the negative, y = on the print. Film moves on, so a speck is there for one frame only
vec2 dust(vec2 px){vec2 um=px*uWUm,o=fibres(um);if(uWear.x<=0.)return o;float a=uWear.x,m=a*(0.35+0.65*a)*(0.5+n1(uWFr/5.,31.));
 float s=0.32+0.68*a;vec2 d=vec2(max(speck(um,620.,0.11*m,15.,0.,0.),speck(um+300.,1900.,0.4*m,24.,1.,50.)),
  max(speck(um+170.,620.,0.14*m,15.,0.,100.),speck(um+800.,1900.,0.5*m,26.,1.,150.)));return max(o,d*s);}
// scratches: xyz = how much of the magenta, cyan and yellow layers is stripped (emulsion side), w = base side (shade).
// Long lines that run on from frame to frame for 2 to 8 seconds, wander, fade in and out and break up, and short rubs for one frame
vec4 scratch(vec2 uv){vec4 r=vec4(0);float a=uWear.y;if(a<=0.)return r;float X=uv.x*uWSz.x*uWUm,Y=uv.y*uWSz.y*uWUm,WX=uWSz.x*uWUm;
 for(int i=0;i<9;i++){float fi=float(i);bool rub=i>5;float len=rub?1.:50.+140.*hs(vec3(fi,3.,9.)),ph=(uWFr+(rub?0.:hs(vec3(fi,5.,1.))*len))/len,g=floor(ph),t=ph-g;
  float go=rub?a*0.3:(i==0?0.8+a:a*(1.15-0.13*fi));if(hs(vec3(g,fi,1.))>go)continue;
  float w=4.+13.*hs(vec3(g,fi,3.))*(0.35+0.65*a),env=1.,x=WX*hs(vec3(g,fi,2.)),br;
  if(rub){float y0=uWSz.y*uWUm*hs(vec3(g,fi,8.)),h=300.+2600.*hs(vec3(g,fi,9.)),u=(Y-y0)/h;if(abs(u)>1.)continue;br=(1.-u*u)*(0.4+0.6*ns(vec2(Y/90.,g),fi));x+=(Y-y0)*0.25*(hs(vec3(g,fi,10.))-0.5);}
  else{float run=Y/1000.+uWFr*19.;                                                        // the mark is fixed on the film, the film runs
   env=smoothstep(0.,0.08,t)*smoothstep(1.,0.9,t);x+=260.*(n1(uWFr/40.,fi+g)-0.5)+14.*(n1(run*0.5,fi+60.)-0.5);
   br=smoothstep(0.22,0.6,n1(run*0.22,fi+70.+g))*(0.55+0.45*n1(run*4.,fi+80.));br=max(br,0.2);}
  float own=0.5+0.5*hs(vec3(g,fi,11.)),s=env*br*own*min(1.,0.18+1.1*a),d=X-x,l=line(abs(d),w,w*0.5)*s;
  float k=hs(vec3(g,fi,6.)),deep=a*own;if(k<0.5)r.w=max(r.w,l);else{r.x=max(r.x,l);if(deep>0.35)r.y=max(r.y,l*0.8);if(deep>0.7)r.z=max(r.z,l*0.8);}}
 return r;}
// a hair caught in the camera gate: it grows in from the edge (mostly top or bottom), a little out of focus, stays for seconds and
// trembles as the film runs past. The first one is always there, so the slider shows something at once; more gives a second one
float hair(vec2 px){float a=uWear.z;if(a<=0.)return 0.;vec2 um=px*uWUm,sz=uWSz*uWUm;float o=0.;
 for(int i=0;i<2;i++){float fi=float(i),len=i==0?110.:170.,ph=(uWFr+fi*63.)/len,b=floor(ph),t=ph-b;vec3 k=vec3(b,fi,33.);
  float on=i==0?0.35+0.6*a:a*0.65;if(!(i==0&&b<0.5)&&hs(k)>on)continue;if(t>0.45+0.55*hs(k+vec3(0.,0.,9.)))continue;
  float e=hs(k+vec3(0.,0.,1.)),al=0.08+0.84*hs(k+vec3(0.,0.,2.)),th;vec2 at;
  if(e<0.4){at=vec2(al*sz.x,-60.);th=1.5708;}else if(e<0.75){at=vec2(al*sz.x,sz.y+60.);th=-1.5708;}else if(e<0.875){at=vec2(-60.,al*sz.y);th=0.;}else{at=vec2(sz.x+60.,al*sz.y);th=3.1416;}
  float L=sz.y*(0.1+0.2*hs(k+vec3(0.,0.,3.)))*(0.55+0.45*a);if(distance(um,at)>L*1.05+150.)continue;
  th+=1.5*(hs(k+vec3(0.,0.,4.))-0.5)+0.05*(n1(uWFr*0.7,fi+40.)-0.5);at+=9.*vec2(hs(vec3(uWFr,fi,41.))-0.5,hs(vec3(uWFr,fi,42.))-0.5);
  float w=sz.y*(0.0011+0.0011*hs(k+vec3(0.,0.,6.)));o=max(o,line(fibre(um,at,th,L,0.75,k),w,w*0.6)*(0.5+0.5*a));}
 return o;}
`;
const LEAK = `
// light that got in (owner, 10 Dec): extra light on the negative, added to the exposure, so the film processes it.
// uLk: x leaks, y head flash (extra stops over the whole frame), z tail fog, w still picture (1: show one leak at its peak).
// uLkF: frame; uLkS: (aspect, side the tail fog comes from). A leak through the base hits the red layer first: per layer
// response (1, .28, .07), so it reads red, then orange, then yellow-white as it grows. Light through the front is warmer white.
uniform vec4 uLk;uniform vec3 uLkS;
float lh(vec3 p){p=fract(p*vec3(.1031,.1030,.0973));p+=dot(p,p.yxz+33.33);return fract((p.x+p.y)*p.z);}
float lnz(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(lh(vec3(i,1.)),lh(vec3(i+vec2(1,0),1.)),f.x),mix(lh(vec3(i+vec2(0,1),1.)),lh(vec3(i+1.,1.)),f.x),f.y);}
vec3 leakAt(vec2 uv,vec3 Ew){vec3 add=vec3(0);vec2 p=vec2(uv.x*uLkS.x,uv.y);float fr=uLkS.z;
 if(uLk.x>0.){for(int k=0;k<2;k++){float fk=float(k),len=40.+40.*fk,ph=(fr+fk*31.)/len,b=floor(ph),t=fract(ph);
  float env=sin(3.14159*t);env*=env;bool on=lh(vec3(b,fk,3.))<0.25+0.6*uLk.x;if(uLk.w>0.){env=1.;on=k==0;b=7.;}if(!on)continue;
  float e=floor(lh(vec3(b,fk,4.))*4.);float along=0.15+0.7*lh(vec3(b,fk,5.))+0.08*sin(fr*0.03+fk);float r=0.25+0.45*lh(vec3(b,fk,6.));
  vec2 c=e<1.?vec2(-0.1,along):e<2.?vec2(uLkS.x+0.1,along):e<3.?vec2(along*uLkS.x,-0.1):vec2(along*uLkS.x,1.1);
  vec2 d=p-c;if(e<2.)d.y*=0.55;else d.x*=0.55*uLkS.x/1.;float w=lnz(p*3.+vec2(fr*0.02,b*7.))*0.6+lnz(p*9.+b)*0.4;
  float I=env*exp(-dot(d,d)/(2.*r*r))*(0.6+0.8*w)*(0.8+3.*uLk.x)*(0.6+0.8*lh(vec3(b,fk,7.)));
  vec3 resp=lh(vec3(b,fk,8.))<0.75?vec3(1.,.28,.07):vec3(1.,.72,.45);add+=I*resp*Ew;}}
 if(uLk.z>0.){float s=uLkS.y<0.5?uv.x:1.-uv.x;float w=0.7+0.6*lnz(vec2(uv.y*4.,s*2.+fr*0.1));
  add+=uLk.z*exp(-s*(1.5+2./max(uLk.z,0.05)))*w*12.*vec3(1.,.3,.08)*Ew;}
 return add;}
`;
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
// a part's six changes (exposure, contrast, temp, tint ; sat, hue), on linear light
const THING = `vec3 thing(vec3 x,vec4 A,vec2 B){ // A = exposure, contrast, temp, tint ; B = sat, hue
 x*=exp2(A.x);if(A.z!=0.||A.w!=0.)x*=wbGain(A.z,A.w);
 vec3 lab=toLab(max(x,0.));float L0=lab.x,L=A.y!=0.?conF(L0,exp2(A.y)):L0;vec2 ab=lab.yz*(L0>1e-5?min(L/L0,1.):0.);
 float C=length(ab)*(1.+B.x),h=atan(ab.y,ab.x)+radians(B.y);return gamut(fromLab(vec3(L,C*cos(h),C*sin(h))),L);}
`;
// the lens blur's circle of confusion at p (radius in FULL-size pixels): distance from the focus, tilt-shift band, a layer's blur
// Where the distances step from near to far ACROSS the focus, the soft step passes through the focus and would leave a thin
// sharp line round a blurred thing; so a pixel there takes at least the smaller blur of its two sides (nearest and farthest
// distance a texel and a half round it).
const DOFC = `uniform sampler2D tD,tMat,tMat2;uniform int uHasD,uProt,uNPB;uniform float uFocus,uRange,uAmt,uTilt,uTPos,uTW,uTAng,uTAsp;uniform float uPB[8];uniform vec2 uDpx;
float cocD(float d){return uAmt*clamp((abs(d-uFocus)-0.5*uRange)/0.5,0.,1.);}
float cocAt(vec2 p){float c=0.;
 if(uHasD==1&&uAmt>0.){float d=clamp(texture(tD,p).r,0.,1.),lo=d,hi=d;
  for(int i=0;i<8;i++){float t=float(i)*0.7853982;float e=clamp(texture(tD,p+uDpx*vec2(cos(t),sin(t))).r,0.,1.);lo=min(lo,e);hi=max(hi,e);}
  c=max(cocD(d),min(cocD(lo),cocD(hi)));}
 if(uTilt>0.){float x=(p.x-0.5)*uTAsp,y=(1.-p.y)-uTPos,dd=abs(-sin(uTAng)*x+cos(uTAng)*y);c=max(c,uTilt*clamp((dd-0.5*uTW)/0.3,0.,1.));}
 if(uNPB>0||uProt>=0){vec4 m0=texture(tMat,p),m1=texture(tMat2,p);
  if(uProt>=0)c*=1.-smoothstep(0.,0.5,uProt<4?m0[uProt]:m1[uProt-4]);   // half way into its soft edge already counts as the kept layer
  if(uNPB>0)for(int i=0;i<8;i++)c=max(c,uPB[i]*(i<4?m0[i]:m1[i-4]));}   // a layer's own Blur still works on a layer kept sharp
 return c;}
`;
const FS = {
  // ---- the old film page's shaders, unchanged
  expo: HDR + LUTC + LEAK + `uniform sampler2D tIn;uniform sampler3D tL;uniform float uGain,uHi;uniform vec2 uWv;
void main(){vec3 c=texture(tIn,uv+uWv).rgb;vec3 E=texture(tL,lc(c)).rgb;float m=max(c.r,max(c.g,c.b));float t=clamp((m-0.82)/0.18,0.,1.);
E*=exp2(uHi*t*t);vec3 Ew=texture(tL,lc(vec3(1))).rgb;o=vec4((E*exp2(uLk.y)+leakAt(uv,Ew))*uGain,1);}`,
  down: HDR + `uniform sampler2D t;uniform vec2 px;void main(){float s=0.;for(int i=0;i<2;i++)for(int j=0;j<2;j++)s+=texture(t,uv+px*(vec2(i,j)*2.-1.)).r;s*=0.25;o=vec4(s,s,0,1);}`,
  blur: HDR + `uniform sampler2D t;uniform vec2 dir;uniform vec3 sig;uniform int R;
void main(){vec3 s=max(sig,vec3(0.05));vec3 a=vec3(0),ws=vec3(0);for(int i=-R;i<=R;i++){float f=float(i);vec3 w=exp(-f*f/(2.*s*s));a+=w*texture(t,uv+dir*f).rgb;ws+=w;}o=vec4(a/ws,1);}`,
  // grain: tMV holds the mean density (r) and each colour layer's grain variance (g, b, a = red, green, blue layer), shaped on
  // Kodak's granularity charts and real scans (docs/STATE.md, 12 Dec 2026). uRho = how much of the draw the three layers share.
  // A density the grain pushes under zero is let through in fin (A0), so the grain does not brighten the blacks.
  // (round 4) a layer's own grain and halation add to the shot's by the layer's matte: uPGr / uPHa in film.grain / film.hal units
  grain: HDR + WEAR + `uniform sampler2D tE,tH,tMV,tMat,tMat2;uniform vec3 uHal;uniform float uHalF,uArea,uPush,uGrain;uniform uint uSeed;uniform int uNPF;uniform float uPGr[8],uPHa[8];uniform vec3 uMono;uniform float uRho;
uvec3 pcg(uvec3 v){v=v*1664525u+1013904223u;v.x+=v.y*v.z;v.y+=v.z*v.x;v.z+=v.x*v.y;v^=v>>16u;v.x+=v.y*v.z;v.y+=v.z*v.x;v.z+=v.x*v.y;return v;}
vec3 u01(uvec3 v){return (vec3(pcg(v)>>8u)+0.5)/16777216.;}
void main(){vec2 h=texture(tH,uv).rg;float gk=uGrain,hk=uHalF;
if(uNPF==1){vec4 m0=texture(tMat,uv),m1=texture(tMat2,uv);for(int i=0;i<8;i++){float m=i<4?m0[i]:m1[i-4];gk+=uPGr[i]*m;hk+=uPHa[i]*m;}gk=max(gk,0.);hk=max(hk,0.);}
vec3 E=texture(tE,uv).rgb+(0.6*h.r+0.4*h.g)*uHal*hk;bool mono=uMono.x+uMono.y+uMono.z>0.;if(mono)E=vec3(dot(E,uMono));E*=1.-0.97*hair(uv*uWSz);
uvec2 q=uvec2(gl_FragCoord.xy);vec3 a=u01(uvec3(q,uSeed*2u)),b=u01(uvec3(q,uSeed*2u+1u));
vec3 z=sqrt(-2.*log(a))*cos(6.2831853*b);if(mono)z=vec3(z.x);if(uRho>0.){float z0=sqrt(-2.*log(a.x))*sin(6.2831853*b.x);z=sqrt(uRho)*z0+sqrt(1.-uRho)*z;}vec3 D;float pk=1.+0.15*uPush;
for(int c=0;c<3;c++){float le=log(max(E[c],1e-7))/2.302585+uPush*0.1204;float x=(clamp((le+3.5)/7.,0.,1.)*255.+0.5)/256.;
vec4 mv=texture(tMV,vec2(x,0.5));float m=max(mv.r,0.)*pk,v=max(mv[c+1],0.)/uArea*pk*pk*gk*gk;
D[c]=m+sqrt(v)*z[c];}o=vec4(D,1);}`,
  fin: HDR + LUTC + WEAR + `uniform sampler2D tD,tB,tPC;uniform sampler3D tN2P,tPJ,tNG;uniform mat3 uW,uKp,uKn;uniform float uBeta,uBleach,uDisp;uniform vec3 uLnL;uniform int uNeg,uMonoP;
void main(){vec3 D=texture(tD,uv).rgb;vec3 Bl=texture(tB,uv).rgb;vec3 A0=D/(1.+uBeta*(uW*Bl)),A=max(A0,0.);
vec3 rgb;if(uNeg==1){rgb=max(uKn*exp(texture(tNG,lc(A/5.)).rgb),0.);}else{
vec2 dw=dust(uv*uWSz);vec4 sc=scratch(uv);
vec3 lp=(texture(tN2P,lc(A/5.)).rgb-2.302585*min(A0,vec3(0))+uLnL)/2.302585+log(max(1.-0.97*dw.x,0.03))/2.302585;vec3 x=(clamp((lp+2.5)/5.,0.,1.)*255.+0.5)/256.;
vec3 Ap=vec3(texture(tPC,vec2(x.r,.5)).r,texture(tPC,vec2(x.g,.5)).g,texture(tPC,vec2(x.b,.5)).b);
Ap+=uBleach*dot(Ap,vec3(1./3.));Ap*=vec3(1.-0.9*sc.y,1.-0.9*sc.x,1.-0.9*sc.z);
rgb=max(uKp*exp(texture(tPJ,lc(Ap/5.)).rgb),0.)*uDisp*(1.-0.95*dw.y)*(1.-0.6*sc.w);}if(uMonoP==1)rgb=vec3(dot(rgb,vec3(.2126,.7152,.0722)));o=vec4(rgb,1);}`,

  // ---- new: stage 0 + 1 (+ highlight recovery and weave for the film) -> linear light
  pre: HDR + COL + `uniform sampler2D tIn,tMat,tMat2;uniform sampler3D tLut;uniform int uLutOn,uNPH;uniform float uLutA,uLutN,uHi,uGain;uniform float uPHi[8];uniform vec2 uWv;uniform vec3 uWB;
void main(){vec3 c=texture(tIn,uv+uWv).rgb;
if(uLutOn==1)c=mix(c,texture(tLut,(clamp(c,0.,1.)*(uLutN-1.)+0.5)/uLutN).rgb,uLutA);
vec3 x=lin(c);float m=max(c.r,max(c.g,c.b));float t=clamp((m-0.82)/0.18,0.,1.);float hi=uHi;
if(uNPH==1){vec4 m0=texture(tMat,uv),m1=texture(tMat2,uv);for(int i=0;i<8;i++)hi+=uPHi[i]*(i<4?m0[i]:m1[i-4]);hi=clamp(hi,0.,5.);}   // a layer's own (round 4)
o=vec4(x*uGain*uWB,exp2(hi*t*t));}`,  // alpha: the film's highlight recovery factor, used by expoL
  // the film's exposure from linear light. The old table is linear in light, so light above white is scaled into it and back
  // out: at exposure 0 this is exactly the old path, and +stops keep going up into the film's shoulder instead of clipping.
  expoL: HDR + LUTC + COL + LEAK + `uniform sampler2D tIn;uniform sampler3D tL;uniform float uGain;
void main(){vec4 s=texture(tIn,uv);vec3 x=max(s.rgb,0.);float m=max(1.,max(x.r,max(x.g,x.b)));vec3 Ew=texture(tL,lc(vec3(1))).rgb;o=vec4((texture(tL,lc(enc(x/m))).rgb*m*s.a*exp2(uLk.y)+leakAt(uv,Ew))*uGain,1);}`,
  // lens: quarter-size copy of linear light
  qdown: HDR + `uniform sampler2D t;uniform vec2 px;void main(){vec3 s=vec3(0);for(int i=0;i<2;i++)for(int j=0;j<2;j++)s+=texture(t,uv+px*(vec2(i,j)*2.-1.)).rgb;o=vec4(s*0.25,1);}`,
  // lens: one direction of a gaussian, with an optional bright-pass on the way in, spaced taps for wide blurs
  lblur: HDR + `uniform sampler2D t;uniform vec2 dir;uniform float sig,stp,thr;uniform int R;
vec3 bp(vec3 s){if(thr<=0.)return s;float l=dot(s,vec3(0.2126,0.7152,0.0722));float w=clamp((l-thr)/(thr*0.4+0.11),0.,1.);return s*w*w;}
void main(){vec3 a=vec3(0);float ws=0.;for(int i=-R;i<=R;i++){float f=float(i)*stp;float w=exp(-f*f/(2.*sig*sig));a+=w*bp(texture(t,uv+dir*f).rgb);ws+=w;}o=vec4(a/ws,1);}`,
  // streaks (12 Dec 2026). skey: how much a spot is a LIGHT (near clipping, judged by its strongest colour, so a red or green lamp
  // counts; the cube of the step over the limit, so a light near the limit comes up softly and does not blink). ssrc: take away
  // what is bright all around (skey blurred wide: a shirt, a wall, a white sky), keep small lights, trim their top and bottom so the
  // line is thinner than the lamp, and colour it: mostly the lens coating's blue, a little of the lamp's own colour.
  skey: HDR + `uniform sampler2D t;void main(){vec3 s=texture(t,uv).rgb;float v=clamp((max(s.r,max(s.g,s.b))-0.68)/0.32,0.,1.2);o=vec4(v*v*v);}`,
  ssrc: HDR + `uniform sampler2D t,tK,tW,tMat,tMat2;uniform float uW[8],uS,py;
void main(){float k=texture(tK,uv).r,w=texture(tW,uv).r;float g=clamp(1.2-3.*w/(k+0.02),0.,1.);float as=0.;
 for(int i=1;i<=4;i++){float d=float(i*i)*py;as+=abs(texture(tK,uv+vec2(0,d)).r-texture(tK,uv-vec2(0,d)).r);}
 float m=uS;if(m<0.){vec4 m0=texture(tMat,uv),m1=texture(tMat2,uv);m=0.;for(int i=0;i<8;i++)m+=uW[i]*(i<4?m0[i]:m1[i-4]);}
 vec3 s=texture(t,uv).rgb;float l=max(s.r,max(s.g,s.b));o=vec4((vec3(0.2,0.52,1.25)*l+s*vec3(0.22,0.25,0.35))*min(k,1.5)*g*(1.-0.75*min(as*0.3,1.))*m,1);}`,
  sadd: HDR + `uniform sampler2D a,b,c;void main(){o=vec4(texture(a,uv).rgb*0.5+texture(b,uv).rgb*1.0+texture(c,uv).rgb*1.5,1);}`,
  // (round 4) a layer's own glow and streak: the bright part of the quarter copy weighted by the layers' mattes (qbp), blurred
  // like the shot's, so they spread out of the layer; its own mist adds to the shot's mist where the layer is
  qbp: HDR + `uniform sampler2D t,tMat,tMat2;uniform float uW[8];uniform float thr;
void main(){vec3 s=texture(t,uv).rgb;float l=dot(s,vec3(0.2126,0.7152,0.0722));float w=clamp((l-thr)/(thr*0.4+0.11),0.,1.);
 vec4 m0=texture(tMat,uv),m1=texture(tMat2,uv);float k=0.;for(int i=0;i<8;i++)k+=uW[i]*(i<4?m0[i]:m1[i-4]);o=vec4(s*w*w*k,1);}`,
  lens: HDR + `uniform sampler2D tL,tG,tM,tS,tG2,tS2,tMat,tMat2;uniform vec2 px,asp;uniform float uSoft,uSoftR,uFr,uGlow,uMist,uStreak,uVig,uVigS;uniform int uNPL;uniform float uPM[8];
vec3 sm(vec2 p){vec3 c=texture(tL,p).rgb;if(uSoft<=0.)return c;vec2 d=px*uSoftR;
 vec3 e=texture(tL,p+vec2(d.x,0)).rgb+texture(tL,p-vec2(d.x,0)).rgb+texture(tL,p+vec2(0,d.y)).rgb+texture(tL,p-vec2(0,d.y)).rgb;
 vec3 g=texture(tL,p+d).rgb+texture(tL,p-d).rgb+texture(tL,p+vec2(d.x,-d.y)).rgb+texture(tL,p+vec2(-d.x,d.y)).rgb;
 return mix(c,(4.*c+2.*e+g)/16.,uSoft);}
void main(){vec2 d=(uv-0.5)*asp;float r2=dot(d,d);vec3 x;
if(uFr>0.){float k=uFr*0.006*r2;vec2 du=uv-0.5;x=vec3(sm(0.5+du*(1.+k)).r,sm(uv).g,sm(0.5+du*(1.-k)).b);}else x=sm(uv);
float mi=uMist;if(uNPL==1){vec4 m0=texture(tMat,uv),m1=texture(tMat2,uv);for(int i=0;i<8;i++)mi+=uPM[i]*(i<4?m0[i]:m1[i-4]);mi=min(mi,1.);}
if(uGlow>0.||mi>0.){vec3 G=texture(tG,uv).rgb;x+=G*(uGlow*2.0+mi*0.5);}
if(mi>0.){vec3 M=texture(tM,uv).rgb;x=x*(1.-0.3*mi)+M*0.3*mi+0.012*mi;}
float nw=1.-0.85*clamp(max(x.r,max(x.g,x.b)),0.,1.);   // a lamp is already white: the line does not tint it
if(uStreak>0.)x+=texture(tS,uv).rgb*uStreak*uStreak*(3.-2.*uStreak)*2.6*nw;
if(uNPL==1)x+=texture(tG2,uv).rgb*2.0+texture(tS2,uv).rgb*2.6*nw;
if(uVig>0.)x*=1.-0.85*uVig*smoothstep(1.-0.9*uVigS,1.15,sqrt(r2));
o=vec4(x,texture(tL,uv).a);}`,

  // ---- new: stages 4 to 7 and amount, one pass. Writes CODE values (what the screen and the file get).
  post: HDR + COL + THING + `uniform sampler2D tIn,tSrc,tCurve,tMat,tMat2,tC,tD,tFG,tFS,tRim;uniform sampler3D tLut;
uniform sampler2D tFogT;uniform int uFog,uFogT,uHasC,uHasD,uNF,uRimCh;uniform int uKeep[8];uniform float uFogA,uStart,uHaze,uHt,uHz,uPatch,uToL,uGlowF,uShaft,uRimA,uTime;
uniform vec3 uFogC,uExt,uIns;uniform vec2 uLp,uNS;uniform vec4 uNA,uFA;uniform vec2 uNB,uFB;
uniform int uIn,uGrade,uCurves,uLutOn,uNthing;uniform float uShK,uLutA,uLutN,uAmount,uNoise,uMono,uTwo,uSkin;uniform vec2 uBars,uSz;uniform vec3 uMonoW;uniform uint uSeed;
uniform vec4 uTone;uniform float uHighs,uSat,uVib,uBal;uniform vec3 uWh[3];uniform vec3 uBand[8];uniform float uBandC[8];
uniform int uTOn[8];uniform vec4 uTA[8];uniform vec2 uTB[8];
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
vec3 inp(sampler2D t){vec3 x=texture(t,uv).rgb;
 if(uIn==0)x=lin(x);
 else if(uIn==1&&uShK>0.){float m=max(x.r,max(x.g,x.b));if(m>0.8){float s=(m-0.8)/0.2;x*=(0.8+0.2*s/(1.+uShK*s))/m;}}
 return x;}
// grade, near / far (by the distances), parts
vec3 G(vec3 x,vec4 M,vec4 M2,float d){
 if(uGrade==1)x=grade(x);
 if(uNF==1&&d>=0.){float w=smoothstep(uNS.x-0.5*uNS.y,uNS.x+0.5*uNS.y,d);x=mix(thing(x,uNA,uNB),thing(x,uFA,uFB),w);}
 if(uNthing>0){for(int i=0;i<8;i++){float m=i<4?M[i]:M2[i-4];if(uTOn[i]==1&&m>0.002)x=mix(x,thing(x,uTA[i],uTB[i]),m);}}
 return x;}
float h21(vec2 p){uvec2 q=uvec2(ivec2(p)+32768);uint h=q.x*1973u+q.y*9277u;h=(h<<13u)^h;h=h*(h*h*15731u+789221u)+1376312589u;return float(h&0x7fffffu)/8388608.;}
float vn(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h21(i),h21(i+vec2(1,0)),f.x),mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),f.x),f.y);}
// the air (round 3): fog as light lost and light gained, x T + C (1 - T') with T = exp(-tau ext), T' = exp(-tau ins) per colour
vec3 fog(vec3 x,float d,vec4 M,vec4 M2){
 vec2 q=vec2(uv.x,1.-uv.y),as=vec2(uSz.x/uSz.y,1.);float f,h;
 // with distances: u = how far past the start; it starts with a soft knee (no line where the fog begins), then as before u (2 - u)
 if(d<0.){f=0.6*uFogA;h=0.45*uHaze;}else{float u=clamp((d-uStart)/max(1e-3,1.-uStart),0.,1.);u=(u<0.25?u*u*2.:u-0.125)/0.875;f=uFogA*u*(2.-u);h=uHaze*0.6*(0.15+0.85*d);}
 float tau=-log(max(1.-0.9*clamp(f,0.,1.),1e-4));   // the old fog's share 0.9 f, as a thickness
 if(uHt>0.){float y=q.y,a=y<uHz?exp(-(uHz-y)*6.):1.+0.6*clamp((y-uHz)/max(1.-uHz,1e-3),0.,1.);tau*=mix(1.,a,uHt);}   // low fog
 if(uPatch>0.){vec2 p=q*as;float n=0.65*vn(p*3.+vec2(0.12,0.03)*uTime)+0.35*vn(p*9.+vec2(-0.5,0.15)*uTime+17.);tau*=mix(1.,0.3+1.4*smoothstep(0.15,0.85,n),uPatch);}
 float keep=0.;for(int i=0;i<8;i++)if(uKeep[i]==1)keep=max(keep,i<4?M[i]:M2[i-4]);   // a person the AI selected stays clear
 float d0=max(1.-exp(-tau),h);tau*=1.-keep;h*=1.-keep;
 // the fog takes the colour the look gives a light grey (tFogT: that grey through camera, film and grade), at its own brightness
 vec3 C=uFogC,HZ=vec3(0.279,0.297,0.324);if(uFogT==1){vec3 g=lin(texture(tFogT,vec2(0.5)).rgb),t=g/max(dot(g,Y709),1e-4);C=0.34*t;HZ*=t/(uFogC/0.34);}
 if(uToL>0.){vec2 e=(q-uLp)*as;C*=1.+uToL*2.5*exp(-dot(e,e)/0.18)*vec3(1.08,1.,0.86);}   // brighter and warmer toward the light
 x=x*exp(-tau*uExt)+C*(1.-exp(-tau*uIns));
 x=x*(1.-h)+HZ*h;
 float dn=max(1.-exp(-tau),h);   // how thick the air is here
 if(uGlowF>0.)x+=texture(tFG,uv).rgb*uGlowF*6.*dn;
 if(uShaft>0.)x+=texture(tFS,uv).rgb*uShaft*2.*dn;
 // backlight: the layer's matte blurred outward, outside the layer, times how thick the air is there (before keeping him clear),
 // stronger on the side of the layer that faces the light point
 if(uRimCh>=0){int k=uRimCh&3;float m=uRimCh<4?M[uRimCh]:M2[uRimCh-4],mb=texture(tRim,uv)[k];
  if(mb>0.002){vec2 e=1./vec2(textureSize(tRim,0));vec2 gr=vec2(texture(tRim,uv+vec2(e.x,0))[k]-texture(tRim,uv-vec2(e.x,0))[k],texture(tRim,uv+vec2(0,e.y))[k]-texture(tRim,uv-vec2(0,e.y))[k]);
   vec2 l=(vec2(uLp.x,1.-uLp.y)-uv)*as;float f=length(gr)>1e-5&&length(l)>1e-4?dot(-normalize(gr),normalize(l)):0.;
   x+=uRimA*1.6*mb*(1.-m)*d0*(0.3+0.7*smoothstep(-0.3,0.7,f))*C*vec3(1.25,1.,0.7);}}
 return x;}
float sband(float v,float a,float b,float e){float w=1.;if(a>0.001)w*=smoothstep(a-e,a+e,v);if(b<0.999)w*=1.-smoothstep(b-e,b+e,v);return w;}
// keep skin natural: the skin of the SOURCE (the Skin preset's colour range), its colour brought back, the graded lightness kept
vec3 skinKeep(vec3 c,vec3 s){vec3 sl=toLab(lin(s));float C=length(sl.yz),h=degrees(atan(sl.z,sl.y));if(h<0.)h+=360.;
 float d=abs(mod(h-55.+540.,360.)-180.),e=max(1.,0.35*24.*0.5);float w=(1.-smoothstep(24.-e,24.+e,d))*sband(C/0.25,0.10,0.75,0.04)*sband(sl.x,0.20,0.95,0.04);
 if(w<0.002)return c;vec3 gl=toLab(lin(c));return mix(c,enc(gamut(fromLab(vec3(gl.x,sl.yz)),gl.x)),w*uSkin);}
void main(){
 vec4 M=texture(tMat,uv),M2=texture(tMat2,uv);float d=uHasD==1?clamp(texture(tD,uv).r,0.,1.):-1.;
 vec3 x=G(inp(tIn),M,M2,d);vec3 c;
 if(uFog==1){vec3 xc=uHasC==1?G(inp(tC),M,M2,d):x;c=enc(fog(xc,d,M,M2))+(enc(x)-enc(xc));}   // the film's grain and halation lie over the fog
 else c=enc(x);
 if(uCurves==1){c=vec3(texture(tCurve,vec2(c.r*255./256.+0.5/256.,.5)).a,texture(tCurve,vec2(c.g*255./256.+0.5/256.,.5)).a,texture(tCurve,vec2(c.b*255./256.+0.5/256.,.5)).a);
  c=vec3(texture(tCurve,vec2(c.r*255./256.+0.5/256.,.5)).r,texture(tCurve,vec2(c.g*255./256.+0.5/256.,.5)).g,texture(tCurve,vec2(c.b*255./256.+0.5/256.,.5)).b);}
 if(uNoise>0.){vec3 a=u01(uvec3(uvec2(gl_FragCoord.xy),uSeed*3u+7u)),b=u01(uvec3(uvec2(gl_FragCoord.xy),uSeed*3u+8u));
  vec3 z=sqrt(-2.*log(a))*cos(6.2831853*b);float Y=dot(c,Y709);c+=uNoise*0.05*(0.35+0.65*(1.-Y)*(1.-Y))*(vec3(z.x)+0.35*vec3(z.y,z.z,(z.y-z.z)*0.7));c=clamp(c,0.,1.);}
 if(uLutOn==1)c=mix(c,texture(tLut,(clamp(c,0.,1.)*(uLutN-1.)+0.5)/uLutN).rgb,uLutA);
 if(uSkin>0.)c=skinKeep(c,texture(tSrc,uv).rgb);
 if(uAmount<1.)c=mix(texture(tSrc,uv).rgb,c,uAmount);
 if(uBars.x<1.||uBars.y<1.){vec2 e=clamp((uBars*0.5-abs(uv-0.5))*uSz+0.5,0.,1.);c*=e.x*e.y;}  // share of the pixel inside the frame
 o=vec4(clamp(c,0.,1.),1);}`,

  // ---- mattes, from the source frame, at reduced size
  matte: HDR + COL + `uniform sampler2D tIn,tK0,tK1,tK2,tK3,tD;uniform int uKind[4];uniform vec4 uKey[4];uniform vec4 uRng[4];uniform vec4 uShp[4];uniform vec3 uShq[4];uniform vec2 uSz;
float band(float v,float a,float b,float e){float w=1.;if(a>0.001)w*=smoothstep(a-e,a+e,v);if(b<0.999)w*=1.-smoothstep(b-e,b+e,v);return w;}
float oval(int i){vec3 q=uShq[i];if(q.z<0.5)return 1.;vec4 s=uShp[i];vec2 d=(vec2(uv.x,1.-uv.y)-s.xy)*uSz;float a=radians(q.x),ca=cos(a),sa=sin(a);
 vec2 r=vec2(ca*d.x+sa*d.y,-sa*d.x+ca*d.y)/(s.zw*uSz);float rr=length(r);return 1.-smoothstep(1.-q.y,1.+1e-3,rr);}
float mk(int i,vec3 lab,float C,float h){int k=uKind[i];if(k==0)return 0.;float m=1.;
 if(k==1){vec4 K=uKey[i],R=uRng[i];float e=max(1.,K.z*K.y*0.5);float d=abs(mod(h-K.x+540.,360.)-180.);
  float hw=K.y>=179.?1.:1.-smoothstep(K.y-e,K.y+e,d);float ee=K.z*0.1+0.005;m=hw*band(C/0.25,R.x,R.y,ee)*band(lab.x,R.z,R.w,ee);}
 else if(k==3){m=i==0?texture(tK0,uv).r:i==1?texture(tK1,uv).r:i==2?texture(tK2,uv).r:texture(tK3,uv).r;}
 else if(k==4){vec4 R=uRng[i];float d=clamp(texture(tD,uv).r,0.,1.);m=band(d,R.x,R.y,R.z*0.5+0.005);}
 return m*oval(i);}
void main(){vec3 lab=toLab(lin(texture(tIn,uv).rgb));float C=length(lab.yz),h=degrees(atan(lab.z,lab.y));if(h<0.)h+=360.;
 o=vec4(mk(0,lab,C,h),mk(1,lab,C,h),mk(2,lab,C,h),mk(3,lab,C,h));}`,
  mblur: HDR + `uniform sampler2D t;uniform vec2 dir;uniform vec4 sig,inv,gam;uniform int R;uniform float stp;
void main(){vec4 s=max(sig,vec4(0.3));vec4 a=vec4(0),ws=vec4(0);for(int i=-R;i<=R;i++){float f=float(i)*stp;vec4 w=exp(-f*f/(2.*s*s));a+=w*texture(t,uv+dir*f);ws+=w;}
 vec4 m=pow(clamp(a/ws,0.,1.),gam);o=mix(m,1.-m,inv);}`,
  // layers: a part inside another part is only inside it (m *= the parent's); "Behind this" leaves out the part it is behind
  // (m *= 1 - that part's). Parents come first in the list, so one pass in order is enough. uG: which four channels to write.
  mnest: HDR + `uniform sampler2D tA,tB;uniform int uPar[8];uniform int uBeh[8];uniform int uG;
void main(){vec4 a=texture(tA,uv),b=texture(tB,uv);float m[8];for(int i=0;i<4;i++){m[i]=a[i];m[i+4]=b[i];}
 for(int i=0;i<8;i++){int p=uPar[i];if(p>=0&&p<i)m[i]*=m[p];}
 float n[8];for(int i=0;i<8;i++)n[i]=m[i];
 for(int i=0;i<8;i++){int q=uBeh[i];if(q>=0)n[i]*=1.-m[q];}
 o=uG==0?vec4(n[0],n[1],n[2],n[3]):vec4(n[4],n[5],n[6],n[7]);}`,
  // ---- 1b light and air, on linear light (alpha carries the film's highlight factor through)
  // (fog and haze moved to the post pass in round 3: they come after the film's tone and the grade, under the grain)
  air: HDR + COL + `uniform sampler2D tIn,tMat,tMat2;
uniform int uLOn[8];uniform vec4 uLA[8];uniform vec4 uLB[8];uniform vec4 uBox[8];
void main(){vec4 s=texture(tIn,uv);vec3 x=s.rgb;vec4 m0=texture(tMat,uv),m1=texture(tMat2,uv);
 for(int i=0;i<8;i++){if(uLOn[i]!=1)continue;float m=i<4?m0[i]:m1[i-4];if(m<0.002)continue;
  vec4 A=uLA[i],B=uLB[i],X=uBox[i];vec2 g2=(uv-X.xy)/max(X.zw,vec2(1e-3));float g=dot(g2,A.xy);float k=smoothstep(-A.z,A.z,g);
  vec3 y=x*(1.+1.2*A.w*k)*(1.-0.75*B.x*(1.-k));if(B.y!=0.)y*=wbGain(0.7*B.y*k,0.);x=mix(x,y,m);}
 o=vec4(x,s.a);}`,
  // ---- 2a lens blur (depth of field, tilt-shift, a layer's own blur), on linear light. docs/PLAN-layers.md round 2.
  // The circle of confusion (CoC, radius in full-size pixels) of each pixel comes from |farness - focus| (minus half the sharp
  // zone), a tilt-shift band, and the blur of a layer times its matte; a protected layer's matte takes it away. The blur is
  // gathered at half size: each sample counts only where its OWN disc (in the chosen shape) reaches this pixel, weighted by
  // 1 / its disc's area, so a sharp thing never leaks into the blurred things round it (no halo) and a blurred thing in front
  // spreads over what is behind it. Samples: half inside the pixel's own disc, half over the widest disc of the frame
  // (weights from both densities), turned per pixel by a fixed noise, then a small fill pass and a full-size mix.
  // dofk: each half-size texel's own CoC (in half-size pixels), once. dofh: the half-size picture; its alpha is how far the
  // texel SPREADS: the smallest CoC round it (a little wider than one texel of the distances or mattes), so the soft edge of a
  // sharp thing (distances half way between near and far) is not spread round it as a halo.
  dofk: HDR + DOFC + `void main(){o=vec4(cocAt(uv)*0.5,0,0,1);}`,
  dofh: HDR + COL + `uniform sampler2D tIn,tK,tMat,tMat2;uniform vec2 uPx;uniform int uEr,uNPB;uniform float uBoost,uThr;uniform float uPBb[8];
void main(){vec3 a=vec3(0);for(int i=0;i<2;i++)for(int j=0;j<2;j++){vec4 s=texture(tIn,uv+uPx*(vec2(i,j)-0.5));a+=s.rgb*s.a;}a*=0.25;   // alpha in: the film's highlight factor, baked in
 ivec2 g=ivec2(gl_FragCoord.xy),sz=textureSize(tK,0);float co=texelFetch(tK,g,0).r,c=co;
 for(int j=-3;j<=3;j++)for(int i=-3;i<=3;i++){if(abs(i)>uEr||abs(j)>uEr)continue;c=min(c,texelFetch(tK,clamp(g+ivec2(i,j),ivec2(0),sz-1),0).r);}
 float b=uBoost;if(uNPB>0){vec4 m0=texture(tMat,uv),m1=texture(tMat2,uv);for(int i=0;i<8;i++)b=max(b,uPBb[i]*(i<4?m0[i]:m1[i-4]));}
 if(b>0.){float y=max(dot(a,Y709),0.),w=smoothstep(uThr,uThr+0.12,sqrt(y))*smoothstep(1.,3.,co);
  if(w>0.){float r=clamp(co,3.,24.),mx=0.;for(int i=0;i<8;i++){float t=float(i)*0.7853982;vec4 s=texture(tIn,uv+uPx*r*vec2(cos(t),sin(t)));mx=max(mx,dot(s.rgb*s.a,Y709));}
   w*=1.-smoothstep(0.35,0.75,mx/max(y,1e-4));}   // only a POINT: brighter than everything round it (a bright window is not boosted)
  a*=1.+4.*b*w;}
 o=vec4(a,c);}`,
  dofg: HDR + DOFC + `uniform sampler2D tH,tK;uniform int uN,uShape;uniform float uR,uBl,uRnd,uRot,uSq,uSw,uCat;uniform vec2 uHpx,uAsp;
float shp(vec2 v,vec2 pos){
 if(uShape==1){float r=length(v),th=atan(v.y,v.x)-uRot,sg=6.2831853/uBl,a=mod(th,sg)-0.5*sg;return mix(r*cos(a)/cos(0.5*sg),r,uRnd);}
 if(uShape==3)return length(vec2(v.x*uSq,v.y));
 float rl=length(pos);vec2 er=rl>1e-4?pos/rl:vec2(0);
 if(uShape==4){vec2 et=vec2(-er.y,er.x);return length(vec2(dot(v,er)*(1.+3.*uSw*rl*rl),dot(v,et)));}
 if(uShape==5)return max(length(v),length(v+er*(1.4*uCat*rl)));
 return length(v);}
void main(){vec4 C=texture(tH,uv);float cp=texelFetch(tK,ivec2(gl_FragCoord.xy),0).r,dp=uHasD==1?texture(tD,uv).r:0.;vec2 pos=(uv-0.5)*uAsp;
 float ap=3.14159*max(cp,0.56)*max(cp,0.56);vec3 acc=C.rgb/ap;float ws=1./ap,wf=0.;
 uvec2 g=uvec2(gl_FragCoord.xy);uint hh=g.x*1973u+g.y*9277u;hh=(hh<<13u)^hh;hh=hh*(hh*hh*15731u+789221u)+1376312589u;float jt=6.2831853*float(hh&0x7fffffu)/8388608.;   // a fixed random turn per pixel
 int H=uN/2;float Rin=max(cp,0.75),Rout=max(uR,Rin),din=float(H)/(3.14159*Rin*Rin),dout=float(H)/(3.14159*Rout*Rout);
 for(int i=0;i<128;i++){if(i>=uN)break;bool inner=i<H;float fi=float(inner?i:i-H)+0.5,rho=sqrt(fi/float(H)),th=fi*2.3999632+jt+(inner?0.:1.3);
  vec2 o=(inner?Rin:Rout)*rho*vec2(cos(th),sin(th));float r=length(o);vec2 q=uv+o*uHpx;
  vec4 S=texture(tH,q);float cq=S.a,c=min(cq,cp),t=0.;
  // a sample IN FRONT spreads by its own blur; one BEHIND shows through this pixel's own blur (the soft edge of a blurred
  // thing is see-through); at the same distance the smaller blur of the two
  if(uHasD==1){float dq=texture(tD,q).r;t=smoothstep(0.,0.03,dp-dq);c=mix(mix(c,cp,smoothstep(0.,0.03,dq-dp)),cq,t);}
  if(c<0.25||r>c+0.5)continue;
  float cov=clamp((1.-shp(-o/c,pos))*c+0.5,0.,1.);if(cov<=0.)continue;
  if(uShape==2)cov*=0.25+1.75*smoothstep(0.55,0.95,r/c);
  float dens=(r<Rin?din:0.)+dout,w=cov/(dens*3.14159*max(c,0.56)*max(c,0.56));acc+=S.rgb*w;ws+=w;wf+=w*t;}
 o=vec4(acc/ws,max(cp,4.*wf/ws));}`,   // alpha: this texel's blur, or how much a blurred thing in front covers it
  doff: HDR + `uniform sampler2D t;uniform vec2 uHpx;
void main(){vec4 C=texture(t,uv);float s=clamp(C.a*0.12,0.,1.5);if(s<0.2){o=C;return;}vec3 a=C.rgb;float ws=1.;
 for(int i=-1;i<=1;i++)for(int j=-1;j<=1;j++){if(i==0&&j==0)continue;vec4 S=texture(t,uv+vec2(i,j)*s*uHpx);float w=exp(-abs(S.a-C.a)*0.7);a+=S.rgb*w;ws+=w;}
 o=vec4(a/ws,C.a);}`,
  dofc: HDR + `uniform sampler2D tIn,tB,tK;uniform vec2 uHs,uWasp;uniform float uScale,uK,uKn;uniform int uWarp;
void main(){vec2 w=uv;if(uWarp==1){vec2 d=(uv-0.5)*uWasp;float r2=dot(d,d);w=0.5+d*uScale*(1.+uK*r2)/uKn/uWasp;}
 vec4 s=texture(tIn,w);vec3 sh=s.rgb*s.a;float c=texture(tK,w).r;
 vec2 f=w*uHs-0.5,i0=floor(f),fr=f-i0;vec3 b=vec3(0);float bw=0.;
 float ab=0.;for(int j=0;j<2;j++)for(int i=0;i<2;i++){vec4 T=texelFetch(tB,ivec2(clamp(i0+vec2(i,j),vec2(0),uHs-1.)),0);float g=(i==0?1.-fr.x:fr.x)*(j==0?1.-fr.y:fr.y);g*=1./(0.15+abs(T.a-c));b+=T.rgb*g;ab+=T.a*g;bw+=g;}
 bw=max(bw,1e-6);b/=bw;o=vec4(mix(sh,b,smoothstep(0.25,1.,max(c,ab/bw))),1);}`,   // sharp, unless blurred or covered by a blurred thing in front

  // ---- 2b a layer's Radial, Zoom or Directional blur (owner, 9 Dec), on linear light, one pass per layer. Each pixel takes the
  // mean of uN samples along its path (round the point, toward the point, or one way), turned by a fixed noise per pixel so few
  // samples give fine grain, not steps. A sample counts by how much it is inside the layer, so a person kept sharp is not
  // smeared into the background round them. The result is mixed in by the layer's matte. In: alpha = the film's highlight
  // factor (baked in here, like the lens blur); out: alpha 1.
  pmove: HDR + `uniform sampler2D tIn,tMat,tMat2;uniform int uC,uKind,uN;uniform float uAmt,uAng;uniform vec2 uCt,uAsp;
float mAt(vec2 p){vec4 m=uC<4?texture(tMat,p):texture(tMat2,p);int c=uC<4?uC:uC-4;return m[c];}
void main(){vec4 C=texture(tIn,uv);vec3 c0=C.rgb*C.a;float m=mAt(uv);if(m<0.002){o=vec4(c0,1);return;}
 uvec2 g=uvec2(gl_FragCoord.xy);uint hh=g.x*1973u+g.y*9277u;hh=(hh<<13u)^hh;hh=hh*(hh*hh*15731u+789221u)+1376312589u;float jt=float(hh&0x7fffffu)/8388608.;
 vec3 acc=vec3(0);float ws=0.;vec2 d=(uv-uCt)*uAsp;
 for(int i=0;i<96;i++){if(i>=uN)break;float s=(float(i)+jt)/float(uN)-0.5;vec2 q;
  if(uKind==1){float a=s*uAmt,cs=cos(a),sn=sin(a);q=uCt+vec2(d.x*cs-d.y*sn,d.x*sn+d.y*cs)/uAsp;}
  else if(uKind==2)q=uCt+(uv-uCt)*(1.+s*uAmt);
  else q=uv+s*uAmt*vec2(cos(uAng),sin(uAng))/uAsp;
  q=clamp(q,vec2(0),vec2(1));vec4 S=texture(tIn,q);float w=0.03+mAt(q);acc+=S.rgb*S.a*w;ws+=w;}
 o=vec4(mix(c0,acc/max(ws,1e-6),m),1);}`,

  // ---- 2c Detail and Sharpness (owner, 9 Dec: "like Resolve's Mid/Detail, with good algorithms"), on linear light.
  // Brightness only, in log2 (stops): l = log2(Y + 0.004) (the small toe leaves deep shadows and their noise alone). Two
  // gaussian blurs of l (sigma 1 px and 0.35 % of the width, scaled with the picture) split it into a fine band (l - g1) and a
  // mid band (g1 - g2). Each band is soft-limited with tanh, so a big edge gets only a little more contrast (no bright or dark
  // halo round it), and steps smaller than about one code value are left out (no sharpened noise or compression blocks). The
  // change in stops scales the pixel's colour as a whole, so hues never shift and no colour fringes appear. Negative Detail
  // takes the limited bands away instead: texture goes, edges stay (skin smoothing). A layer's own Detail and Sharpness add
  // by its matte. dlog: l; dgau: the two blurs at once, one direction per pass (in .r: l, out .r g1, .g g2).
  dlog: HDR + `uniform sampler2D tIn;void main(){vec4 C=texture(tIn,uv);float y=max(dot(C.rgb*C.a,vec3(0.2126,0.7152,0.0722)),0.);o=vec4(log2(y+0.004),0,0,1);}`,
  dgau: HDR + `uniform sampler2D t;uniform vec2 dir;uniform float s1,s2;uniform int R,first;
void main(){float a1=0.,a2=0.,w1=0.,w2=0.;for(int i=0;i<129;i++){int j=i-64;if(j<-R||j>R)continue;float x=float(j);vec4 S=texture(t,uv+dir*x);
 float k1=exp(-0.5*x*x/(s1*s1)),k2=exp(-0.5*x*x/(s2*s2));a1+=k1*S.r;a2+=k2*(first==1?S.r:S.g);w1+=k1;w2+=k2;}
 o=vec4(a1/w1,a2/w2,0,1);}`,
  ddet: HDR + `uniform sampler2D tIn,tB,tMat,tMat2;uniform float uMid,uFine;uniform int uNP;uniform float uPD[8],uPS[8];
void main(){vec4 C=texture(tIn,uv);float y=max(dot(C.rgb*C.a,vec3(0.2126,0.7152,0.0722)),0.),l=log2(y+0.004);vec2 g=texture(tB,uv).rg;
 float md=uMid,fn=uFine;
 if(uNP==1){vec4 m0=texture(tMat,uv),m1=texture(tMat2,uv);for(int i=0;i<8;i++){float m=i<4?m0[i]:m1[i-4];md+=uPD[i]*m;fn+=uPS[i]*m;}}
 md=clamp(md,-1.,1.);fn=clamp(fn,0.,1.);
 float f=l-g.r,d=g.r-g.g,fl=0.3*tanh(f/0.3),dc=0.45*tanh(d/0.45),dl=0.;
 if(md>0.)dl=1.6*md*dc*smoothstep(0.006,0.02,abs(d));
 else if(md<0.)dl=md*(dc+0.5*fl);
 dl+=2.*fn*fl*smoothstep(0.012,0.035,abs(f));
 o=vec4(C.rgb*exp2(clamp(dl,-1.5,1.5)),C.a);}`,

  // ---- the air's glow and light shafts start from a quarter-size copy of the clean picture, in linear light
  fdown: HDR + COL + `uniform sampler2D t;uniform vec2 px;uniform int uIn;
void main(){vec3 s=vec3(0);for(int i=0;i<2;i++)for(int j=0;j<2;j++){vec3 c=texture(t,uv+px*(vec2(i,j)*2.-1.)).rgb;s+=uIn==0?lin(c):c;}o=vec4(s*0.25,1);}`,
  // light shafts, at half size: the bright things near the light (and far away, when the shot has distances) smeared along
  // the line toward the light point: the mean of uN samples from this pixel to the light, fading with the distance to it
  fshaft: HDR + `uniform sampler2D tQ,tD;uniform vec2 uL,uAsp;uniform int uN,uHasD;uniform float uThr;
vec3 src(vec2 p){vec3 s=texture(tQ,p).rgb;float l=dot(s,vec3(0.2126,0.7152,0.0722));float w=clamp((l-uThr)/(uThr*0.5+0.05),0.,1.);
 vec2 e=(p-uL)*uAsp;w*=exp(-dot(e,e)/0.18);if(uHasD==1)w*=smoothstep(0.3,0.7,texture(tD,p).r);return s*w*w;}
void main(){uvec2 g=uvec2(gl_FragCoord.xy);uint hh=g.x*1973u+g.y*9277u;hh=(hh<<13u)^hh;hh=hh*(hh*hh*15731u+789221u)+1376312589u;float j=float(hh&0x7fffffu)/8388608.;
 vec2 dl=(uL-uv)/float(uN),p=uv+dl*j;vec3 a=vec3(0);for(int i=0;i<64;i++){if(i>=uN)break;a+=src(p);p+=dl;}
 o=vec4(a/float(uN)*exp(-1.5*length((uv-uL)*uAsp)),1);}`,

  // ---- 5 a part with a look of its own: that look's picture, with the part's six changes, mixed in by the part's matte
  // an AI layer (owner, 11 Dec): footage the AI redid (Ripple), over the clip, under the grade. uAmt = strength; with a part as
  // its mask (uHasM), only inside it (or everywhere but, uInv). Mixed in linear light, so a half strength does not darken.
  ailay: HDR + COL + `uniform sampler2D tIn,tL,tMat;uniform int uCh,uHasM,uInv;uniform float uAmt;
void main(){vec4 a=texture(tIn,uv);vec3 b=texture(tL,uv).rgb;float m=uAmt;
 if(uHasM==1){float k=texture(tMat,uv)[uCh&3];m*=uInv==1?1.-k:k;}
 o=vec4(enc(mix(lin(a.rgb),lin(b),clamp(m,0.,1.))),a.a);}`,
  pmix: HDR + COL + THING + `uniform sampler2D tA,tB,tMat;uniform int uCh,uAdj;uniform vec4 uTA;uniform vec2 uTB;
void main(){vec3 a=texture(tA,uv).rgb,b=texture(tB,uv).rgb;float m=texture(tMat,uv)[uCh&3];
 if(m>0.002&&uAdj==1)b=enc(thing(lin(b),uTA,uTB));o=vec4(mix(a,b,m),1);}`,
  // ---- the handheld camera (owner, 10 Dec): the camera moves before the lens and the film see the scene, so the scene,
  // its masks and its distances are moved together here, right after they are read. uM0 / uM1: (roll in radians, x, y in
  // picture heights) at shutter open and close; uN samples between them, averaged in linear light (uLin 1) or as they are.
  camw: HDR + COL + `uniform sampler2D tIn;uniform vec3 uM0,uM1;uniform int uN,uLin;uniform float uZoom,uAsp;
void main(){vec4 s=vec4(0);for(int i=0;i<16;i++){if(i>=uN)break;float f=uN>1?float(i)/float(uN-1):0.5;vec3 m=mix(uM0,uM1,f);
 float c=cos(m.x),n=sin(m.x);vec2 p=(uv-0.5)*vec2(uAsp,1.);p=mat2(c,n,-n,c)*p/uZoom+m.yz;p/=vec2(uAsp,1.);
 vec4 x=texture(tIn,clamp(p+0.5,0.,1.));if(uLin==1)x.rgb=lin(x.rgb);s+=x;}
 s/=float(max(uN,1));if(uLin==1)s.rgb=enc(s.rgb);o=s;}`,

  // ---- what the canvas shows
  // show: 0 the picture, 1 the distances (near white .. far black), 2 the selection of part mch (the rest dimmed). In 1 and 2
  // both sides of a compare show the same thing (the page hides the wipe line and the Before / After tags).
  disp: HDR + `uniform sampler2D tA,tB,tMat,tD;uniform vec4 xfA,xfB;uniform vec2 cs,isz,bsz;uniform float splitX,halfX;uniform int mode,near,mch,line,show,hasD;uniform vec3 bg;
vec3 look(sampler2D t,vec2 iu,vec2 sz,vec4 xf){if(near==1)return texelFetch(t,ivec2(clamp(iu,0.,0.99999)*sz),0).rgb;vec2 d=0.25/xf.zw;
 return 0.25*(texture(t,iu+vec2(-d.x,-d.y)).rgb+texture(t,iu+vec2(d.x,-d.y)).rgb+texture(t,iu+vec2(-d.x,d.y)).rgb+texture(t,iu+vec2(d.x,d.y)).rgb);}
void main(){vec2 p=uv*cs;bool bef;vec4 xf;int md=mode;
 if(md==1){bef=p.x<halfX;xf=bef?xfB:xfA;if(bef?p.x>=halfX-1.:p.x<halfX+1.){o=vec4(bg,1);return;}}
 else{xf=xfA;bef=md==3||(md==0&&p.x<splitX);}
 vec2 iu=(p-xf.xy)/xf.zw;if(any(lessThan(iu,vec2(0)))||any(greaterThan(iu,vec2(1)))){o=vec4(bg,1);return;}
 vec3 f=bef?look(tB,iu,bsz,xf):look(tA,iu,isz,xf);
 if(show==1){float d=clamp(texture(tD,iu).r,0.,1.);f=hasD==1?vec3(1.-d):vec3(0.04);}
 else if(mch>=0){float m=texture(tMat,iu)[mch&3];f=mix(vec3(dot(f,vec3(0.2126,0.7152,0.0722)))*0.3,f,m);}
 if(line==1&&md==0&&show==0&&abs(p.x-splitX)<0.75)f=vec3(0.929,0.902,0.839);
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
    for (const id in D.prints || {}) { const pr = D.prints[id]; pr.tN2P = tex3(new Uint16Array(b64(pr.lut_n2p))); pr.tPJ = tex3(new Uint16Array(b64(pr.lut_proj)));
      for (const k in pr.stocks) pr.stocks[k].tPC = tex2(256, 1, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, new Uint16Array(b64(pr.stocks[k].print_curve))); }
    T.zero = tex2(1, 1, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, new Uint16Array(4));
    T.zero3 = (() => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_3D, t); gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); return t; })();
    T.black = tex2(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    T.fogSrc = tex2(4, 4, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64), gl.NEAREST);
  }
  try { buildGL(); }
  catch (e) { throw plainError("The picture engine could not start on this graphics card.", "shader: " + e.message); }

  // ---- state
  let look = normalize({}), lookVer = 1;
  let srcEl = null, srcKind = "", srcW = 0, srcH = 0, srcVer = 0, maxW = 1920;
  let inTex = null;
  const aiTex = new Map();          // AI layer id -> {el, tex, stamp, ver}: its video, uploaded frame by frame
  let aiList = [];                 // [{id, start, end, amount 0..1, mask: part id | null, invert}] in the order they stack
  let pinTex = null;               // a picture shown as the "after" side in the big viewer (the AI's preview frame), or null
  let view = { mode: "after", split: 0.5, zoom: "fit", cx: 0.5, cy: 0.5, matte: -1, show: "picture", bg: [13 / 255, 13 / 255, 12 / 255], line: false };
  const luts = new Map();          // id -> {tex, size}
  const mattes = new Map();        // thing id -> {el, tex, ver} (a video) | {frame, tex, ver} (a frame of a mask file) | {depth: true}
  let depthM = null;               // this frame's distances: {frame, tex, ver}
  let partLooks = {};              // look id -> look, for parts that use another look of this video
  let shots = [];                  // [{start, end}] of the clip, for a focus pull over a shot (setShots)
  let main = null, thumbRig = null, exp = null, lastSeed = 1, lastFrame = null, chainKey = "", disposed = false;

  // A rig is one set of targets at one size; the main view, thumbnails and Save video each have their own.
  function rig(w, h) { return { W: w, H: h, t: {}, curveKey: "", curveTex: null, matteOk: false, subs: {} }; }
  function need(R, name, w, h, u8) { let x = R.t[name]; if (x && x.w === w && x.h === h) return x; freeT(x); return (R.t[name] = fbo(w, h, u8)); }
  function freeRig(R) { if (!R) return; for (const k in R.t) freeT(R.t[k]); R.t = {}; if (R.curveTex) gl.deleteTexture(R.curveTex); R.curveTex = null; for (const k in R.subs || {}) freeRig(R.subs[k]); R.subs = {}; }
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

  // grain drawn once per pixel, made to look like the same clouds averaged over the pixel: the blur (um) that gives the same
  // likeness between neighbours, and the factor that gives the same strength
  const cloudFits = new Map();
  function cloudFit(um, pitch) {
    const key = um + "/" + pitch; if (cloudFits.has(key)) return cloudFits.get(key);
    const q = um / pitch, S = q * Math.SQRT2, n = 400;
    const T = lag => { let a = 0; for (let i = 0; i <= n; i++) { const u = -1 + 2 * i / n; a += (1 - Math.abs(u)) * Math.exp(-((u - lag) ** 2) / (2 * S * S)) / (S * Math.sqrt(2 * Math.PI)); } return a * 2 / n; };
    const disc = s => { const R = Math.ceil(3 * s), w = []; let t = 0; for (let i = -R; i <= R; i++) { const v = Math.exp(-i * i / (2 * s * s)); w.push(v); t += v; } let a = 0, b = 0; for (let i = 0; i < w.length; i++) { a += w[i] * w[i]; if (i) b += w[i] * w[i - 1]; } return [a / t / t, b / a]; };
    const t0 = T(0), want = T(1) / t0; let lo = 0.1, hi = q + 1; for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (disc(m)[1] < want) lo = m; else hi = m; }
    const s = (lo + hi) / 2, out = [s * pitch, (t0 / disc(s)[0]) ** 2]; if (cloudFits.size > 60) cloudFits.clear(); cloudFits.set(key, out); return out;
  }
  // ---- film helpers (the old page's, reading the look instead of S)
  function interp1(a, x) { const n = a.length; let t = (x + 3.5) / 7 * (n - 1); t = Math.max(0, Math.min(n - 1.001, t)); const i = Math.floor(t), f = t - i; return a[i] * (1 - f) + a[i + 1] * f; }
  function tri(a, N2Pa = N2P) {
    const N = 33, p = a.map(v => Math.max(0, Math.min(1, v)) * (N - 1)), i0 = p.map(v => Math.min(N - 2, Math.floor(v))), f = p.map((v, k) => v - i0[k]), o = [0, 0, 0];
    for (let z = 0; z < 2; z++) for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) { const w = (x ? f[0] : 1 - f[0]) * (y ? f[1] : 1 - f[1]) * (z ? f[2] : 1 - f[2]), j = (((i0[2] + z) * N + i0[1] + y) * N + i0[0] + x) * 3; for (let c = 0; c < 3; c++) o[c] += w * N2Pa[j + c]; }
    return o;
  }
  // the print the film is printed on: "classic" is the model's own 2383-style print (the tables at the top of film.json);
  // the others are real print stocks from their data sheets (D.prints), each with its own colour tables and curves per stock
  const printOf = S => (S && S.print && D.prints && D.prints[S.print]) || null;
  function lnLights(st, S) {
    const pr = printOf(S), aim = pr && pr.stocks[S.stock] ? pr.stocks[S.stock].logP_aim : st.logP_aim;
    const le = (S.comp ? S.stops : 0) * 0.30103 + S.push * 0.1204; const m = interp1(st.mean_f32, le) * (1 + 0.15 * S.push);
    const A = m / (1 + st.dir_beta * m), lnP = tri([A / 5, A / 5, A / 5], pr ? pr.n2pF : N2P), pts = [S.pR, S.pG, S.pB];
    return [0, 1, 2].map(c => aim[c] * LN10 - lnP[c] + (pts[c] + S.dens) * 0.025 * LN10);
  }
  for (const k in D.stocks) { const st = D.stocks[k]; if (typeof st.mean_f32 === "string") st.mean_f32 = new Float32Array(b64(st.mean_f32)); }
  for (const id in D.prints || {}) { const pr = D.prints[id]; if (!pr.n2pF) pr.n2pF = new Float32Array(b64(pr.lut_n2p_f32)); }
  // weave and flicker from the frame number: the old page's smoothed random walk, made repeatable
  const rnd = (n, k) => { let h = (Math.imul(n | 0, 374761393) + Math.imul(k, 668265263)) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16; return (h >>> 0) / 4294967295 * 2 - 1; };
  function shake(frame) {
    if (frame === null || frame === undefined) return [0, 0, 0];
    let x = 0, y = 0, f = 0; for (let j = 30; j >= 0; j--) { const n = frame - j; x = 0.85 * x + 0.15 * rnd(n, 1); y = 0.85 * y + 0.15 * rnd(n, 2) * 0.5; f = 0.8 * f + 0.2 * rnd(n, 3); }
    return [x, y, f];
  }

  // the handheld camera at time t (seconds): [roll in radians, x, y in picture heights]. Breathing, body sway, hand tremor, steps.
  function camAt(C, t) {
    const n = (x, k) => { const i = Math.floor(x), f = x - i, s2 = f * f * f * (f * (f * 6 - 15) + 10); return rnd(i, k) * (1 - s2) + rnd(i + 1, k) * s2; };
    const e = 0.6 + 0.9 * C.energy / 100, rig = C.rig / 100, br = C.breath / 100, w = C.walk / 100, amp = C.amount / 100 * 0.035;
    let x = 0, y = 0, r = 0;
    y += br * 0.9 * Math.sin(2 * Math.PI * 0.24 * t + n(t * 0.1, 11) * 2); x += br * 0.3 * n(t * 0.25, 12);
    const sw = 1 - 0.3 * rig;
    x += sw * (0.8 * n(t * 0.7 * e, 13) + 0.4 * n(t * 1.3 * e, 14)); y += sw * (0.6 * n(t * 0.7 * e, 15) + 0.3 * n(t * 1.3 * e, 16));
    const tr = 0.22 * (1 - 0.85 * rig) * (0.5 + 0.6 * e);
    x += tr * (n(t * 7 * e, 17) + 0.5 * n(t * 13 * e, 18)); y += tr * (n(t * 7 * e, 19) + 0.5 * n(t * 13 * e, 20));
    if (w > 0) { const ph = 2 * Math.PI * (1.5 + 0.7 * C.energy / 100) * t; y += w * 0.8 * Math.cos(ph); x += w * 0.6 * Math.sin(ph / 2); r += w * 0.5 * Math.sin(ph / 2); }
    r += C.roll / 100 * (n(t * 0.6 * e, 21) + tr * n(t * 6 * e, 22));
    return [r * C.amount / 100 * 0.03, x * amp, y * amp];
  }
  // the handheld camera: the scene, its masks and its distances moved together, before the lens and the film (see camw).
  // Returns the moved source and masks; restore() puts this frame's distances back afterwards.
  function camPrep(R, L, src, mat, frame) {
    const none = { src, mat, restore() {} };
    if (idle(L, "cam") || !Number.isFinite(frame)) return none;
    const W = R.W, H = R.H, C = L.cam, fps = 24, sh = C.shutter / 360, asp = W / H;
    let m0 = camAt(C, (frame - 0.5 * sh) / fps), m1 = camAt(C, (frame + 0.5 * sh) / fps);
    const px = Math.hypot(m1[1] - m0[1], m1[2] - m0[2]) * H + Math.abs(m1[0] - m0[0]) * W * 0.5;
    let N = sh > 0 ? Math.max(2, Math.min(16, Math.ceil(px / 1.5))) : 1;
    const mid = camAt(C, frame / fps); if (N === 1) { m0 = m1 = mid; }
    const zoom = 1 + 2 * C.amount / 100 * 0.035 * 1.6 + C.roll / 100 * C.amount / 100 * 0.03 * 1.5 * asp;
    const warp = (tex, name, w, h, n, a, b, lin) => { const out = need(R, name, w, h);
      pass(P.camw, out, u => { bind(u, "tIn", 0, tex); gl.uniform3fv(u.uM0, a); gl.uniform3fv(u.uM1, b); gl.uniform1i(u.uN, n); gl.uniform1i(u.uLin, lin ? 1 : 0);
        gl.uniform1f(u.uZoom, zoom); gl.uniform1f(u.uAsp, asp); }); return out; };
    const s2 = warp(src, "camS", W, H, N, m0, m1, true).t;
    let mat2 = mat;
    if (mat) mat2 = Object.assign({}, mat, { t0: warp(mat.t0, "camM0", mat.w, mat.h, N, m0, m1, false).t, t1: mat.t1 ? warp(mat.t1, "camM1", mat.w, mat.h, N, m0, m1, false).t : mat.t1 });
    let restore = () => {};
    if (depthM && depthM.tex && depthM.frame) {
      const keep = depthM.tex, d = warp(keep, "camD", depthM.frame.width, depthM.frame.height, 1, mid, mid, false);
      depthM.tex = d.t; restore = () => { if (depthM && depthM.tex === d.t) depthM.tex = keep; };
    }
    return { src: s2, mat: mat2, restore };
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
  function refreshAi() {
    for (const m of aiTex.values()) if (m.el && m.el.readyState >= 2 && m.el.currentTime !== m.stamp) { m.stamp = m.el.currentTime; upload(m.tex, m.el, false); m.ver++; }
  }
  /** The AI layers that show on this frame, blended over the clip (after the masks are read from the clip itself). */
  function runAi(R, L, src, mat, frame) {
    if (!aiList.length || !Number.isFinite(frame)) return src;
    const TH = L.things.slice(0, MAXP);
    let cur = src, n = 0;
    for (const a of aiList) {
      const m = aiTex.get(a.id);
      if (!m || !m.tex || m.stamp < 0 || !(a.amount > 0) || frame < a.start || frame >= a.end) continue;
      const ch = a.mask ? TH.findIndex(t => t.id === a.mask) : -1, hasM = ch >= 0 && mat;
      if (a.mask && !hasM) continue;     // its mask is not here (another shot, or hidden): show nothing rather than everything
      const out = need(R, "ai" + (n++ % 2), R.W, R.H);
      pass(P.ailay, out, u => { bind(u, "tIn", 0, cur); bind(u, "tL", 1, m.tex); bind(u, "tMat", 2, hasM ? matTex(mat, ch) : T.zero);
        gl.uniform1i(u.uCh, Math.max(0, ch)); gl.uniform1i(u.uHasM, hasM ? 1 : 0); gl.uniform1i(u.uInv, a.invert ? 1 : 0); gl.uniform1f(u.uAmt, a.amount); });
      cur = out.t;
    }
    return cur;
  }
  const aiKey = () => aiList.map(a => [a.id, a.start, a.end, a.amount, a.mask, a.invert, (aiTex.get(a.id) || {}).ver].join(",")).join("|");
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
  // a layer's own blur (thing.fx type "blur"), in full-size pixels at width W, and its bright points
  const partBlurFx = (L, i) => { const t = L.things[i], f = t && t.on && Array.isArray(t.fx) ? t.fx.find(x => x.type === "blur" && x.on !== false && x.amount > 0) : null; return f && partOn(L.things, i) ? f : null; };
  const partBlur = (L, i) => { const f = partBlurFx(L, i); return f && (!f.kind || f.kind === "lens") ? f : null; };
  const partDetail = (L, i) => { const t = L.things[i], a = t && t.adj; return !!(a && (a.detail || a.sharp > 0) && partOn(L.things, i)); };
  const partMove = (L, i) => { const f = partBlurFx(L, i); return f && f.kind && f.kind !== "lens" ? f : null; };
  function plan(L, bake) {
    const lut = lutOf(L), film = L.film.on;
    // a layer's own film (round 4): only with the film on, and not on a layer that has a look of its own (that look decides)
    const own = (t, i) => partOn(L.things, i) && !t.look;
    const partsFilm = !bake && film && L.things.slice(0, MAXP).some((t, i) => partFilmOn(t) && own(t, i));
    const partsLens = !bake && L.things.slice(0, MAXP).some((t, i) => partLensOn(t) && own(t, i));
    const partsHi = partsFilm && L.things.slice(0, MAXP).some((t, i) => t.film && t.film.hi !== 0 && own(t, i));
    const lens = !bake && (!idle(L, "lens") || partsLens), camera = !idle(L, "camera");
    const lutFirst = !!(lut && L.lut.where === "first"), lutLast = !!(lut && L.lut.where === "last");
    const things = !bake && !idle(L, "things");
    const fog = !bake && !idle(L, "air"), light = !bake && !idle(L, "light"), air = light;   // the air pass: relight only (fog is in post)
    const nf = !bake && !idle(L, "nf");
    const partsBlur = !bake && L.things.slice(0, MAXP).some((t, i) => !!partBlur(L, i));
    const partsMove = !bake && L.things.slice(0, MAXP).some((t, i) => !!partMove(L, i));
    const partsDetail = !bake && L.things.slice(0, MAXP).some((t, i) => partDetail(L, i));
    const detail = !bake && (!idle(L, "detail") || partsDetail);
    const blur = !bake && (!idle(L, "blur") || !idle(L, "tilt") || partsBlur);
    const protect = blur && L.blur.on && L.blur.protect ? L.things.slice(0, MAXP).findIndex((t, i) => t.id === L.blur.protect && partOn(L.things, i)) : -1;
    const pre = lutFirst || camera || lens || air || light || blur || partsHi || partsMove || detail;
    const rim = fog && L.air.rim > 0 && L.air.rimLayer ? L.things.slice(0, MAXP).findIndex((t, i) => t.id === L.air.rimLayer && partOn(L.things, i)) : -1;
    return { lut, film, lens, camera, lutFirst, lutLast, things, pre, air, light, blur, partsBlur, partsMove, detail, partsDetail, protect, blurMat: blur && (protect >= 0 || partsBlur), fog, nf, rim, partsFilm, partsLens, partsHi };
  }
  /** Where frame f sits in its shot, 0 (first frame) .. 1 (last). Without shots (setShots) or a frame: 0. */
  /** The light that got in on frame f (see LEAK): uniforms for the exposure shaders. */
  function leakU(u, F, frame, W, H) {
    const on = F.on, still = !Number.isFinite(frame), fr = still ? 0 : frame;
    let head = 0, tail = 0, side = 0;
    if (on && F.flash > 0 && !still) {
      const s = shots.find(x => fr >= x.start && fr < x.end) || { start: 0, end: Infinity };
      const d0 = fr - s.start, d1 = s.end - 1 - fr, h = (s.start * 9301 + 49297) % 233280 / 233280;
      head = F.flash * 2.2 * Math.exp(-d0 / (1.2 + 2.5 * h));                       // stops over: camera not yet at speed
      tail = Number.isFinite(d1) ? F.flash * Math.exp(-d1 / (3 + 5 * h)) : 0;     // the end of the roll, fogged
      side = h < 0.5 ? 0 : 1;
    }
    gl.uniform4f(u.uLk, on ? F.leak : 0, head, tail, still ? 1 : 0); gl.uniform3f(u.uLkS, W / Math.max(H, 1), side, fr);
  }
  function shotT(f) {
    if (f === null || f === undefined || !shots.length) return 0;
    const s = shots.find(x => f >= x.start && f < x.end) || (f >= shots[shots.length - 1].end ? shots[shots.length - 1] : shots[0]);
    return Math.max(0, Math.min(1, (f - s.start) / Math.max(1, s.end - s.start - 1)));
  }
  /** The lens blur's focus on frame f: blur.focus, or during a focus pull eased toward blur.focusEnd. Also the pull's progress. */
  function focusAt(L, f) {
    const B = L.blur; if (!B.pull) return { focus: B.focus, p: 0 };
    const t = shotT(f), a = B.pullStart / 100, b = B.pullEnd / 100;
    let p = b > a + 1e-6 ? Math.max(0, Math.min(1, (t - a) / (b - a))) : (t >= a ? 1 : 0); p = p * p * (3 - 2 * p);
    return { focus: B.focus + (B.focusEnd - B.focus) * p, p };
  }
  // 2a: the lens blur on linear light inp (an fbo; alpha = the film's highlight factor). Returns the blurred fbo (alpha 1).
  const SHAPES = ["round", "blades", "ring", "oval", "swirl", "cateye"];
  function runBlur(R, L, pl, inp, mat, frame) {
    const W = R.W, H = R.H, hw = Math.ceil(W / 2), hh = Math.ceil(H / 2), B = L.blur, Tl = L.tilt, k = 0.025 * W;
    const hasD = !!(depthM && depthM.tex), useB = B.on && !idle(L, "blur");
    const amt = useB && hasD ? B.amount / 100 * k : 0, tilt = Tl.on && Tl.amount > 0 ? Tl.amount / 100 * k : 0;
    const pb = new Float32Array(8), pbb = new Float32Array(8);
    L.things.slice(0, MAXP).forEach((t, i) => { const f = partBlur(L, i); if (f && mat) { pb[i] = f.amount / 100 * k; pbb[i] = (f.boost || 0) / 100; } });
    const npb = pb.some(v => v > 0) ? 1 : 0, { focus, p } = focusAt(L, frame);
    const rmax = Math.max(amt, tilt, ...pb) / 2;
    const dofU = u => {
      bind(u, "tD", 7, hasD ? depthM.tex : T.black); bind(u, "tMat", 8, mat ? mat.t0 : T.zero); bind(u, "tMat2", 9, mat ? mat.t1 : T.zero);
      gl.uniform1i(u.uHasD, hasD ? 1 : 0); gl.uniform1i(u.uProt, mat ? pl.protect : -1); gl.uniform1i(u.uNPB, npb);
      gl.uniform1f(u.uFocus, focus); gl.uniform1f(u.uRange, B.range); gl.uniform1f(u.uAmt, amt);
      gl.uniform1f(u.uTilt, tilt); gl.uniform1f(u.uTPos, Tl.pos / 100); gl.uniform1f(u.uTW, Tl.width / 100); gl.uniform1f(u.uTAng, Tl.angle * Math.PI / 180); gl.uniform1f(u.uTAsp, W / H);
      gl.uniform1fv(u.uPB, pb); gl.uniform2f(u.uDpx, hasD ? 1.5 / depthM.frame.width : 0, hasD ? 1.5 / depthM.frame.height : 0);
    };
    const K = need(R, "bk", hw, hh), Hh = need(R, "bh", hw, hh), G = need(R, "bg", hw, hh), F = need(R, "bf", hw, hh), O = need(R, "bo", W, H);
    pass(P.dofk, K, dofU);
    // how far round a texel to look for a sharp neighbour: one texel of the distances or of the mattes, at least one pixel
    const er = Math.max(1, hasD ? 0.75 * W / depthM.frame.width : 0, mat && mat.w ? 0.75 * W / mat.w : 0);
    pass(P.dofh, Hh, u => { bind(u, "tIn", 0, inp.t); bind(u, "tK", 2, K.t); dofU(u); gl.uniform2f(u.uPx, 1 / W, 1 / H); gl.uniform1i(u.uEr, Math.max(1, Math.min(3, Math.ceil(0.75 * er - 0.25)))); gl.uniform1f(u.uBoost, useB ? B.boost / 100 : 0); gl.uniform1f(u.uThr, B.thresh / 100); gl.uniform1fv(u.uPBb, pbb); });
    let half = Hh;
    if (rmax > 0.3) {
      const a = Math.max(W, H), n = Math.hypot(W / a, H / a), N = 2 * Math.max(16, Math.min(48, Math.round(rmax * 2.5)));
      pass(P.dofg, G, u => {
        bind(u, "tH", 0, Hh.t); bind(u, "tK", 2, K.t); dofU(u); gl.uniform1i(u.uN, N);
        gl.uniform1i(u.uShape, Math.max(0, SHAPES.indexOf(B.shape))); gl.uniform1f(u.uR, rmax + 1);
        gl.uniform1f(u.uBl, B.blades); gl.uniform1f(u.uRnd, B.round / 100); gl.uniform1f(u.uRot, B.rot * Math.PI / 180); gl.uniform1f(u.uSq, B.squeeze);
        gl.uniform1f(u.uSw, B.swirl / 100); gl.uniform1f(u.uCat, B.cat / 100); gl.uniform2f(u.uHpx, 1 / hw, 1 / hh); gl.uniform2f(u.uAsp, (W / a) / n * 2, (H / a) / n * 2);
      });
      pass(P.doff, F, u => { bind(u, "t", 0, G.t); gl.uniform2f(u.uHpx, 1 / hw, 1 / hh); });
      half = F;
    }
    // lens breathing (with a focus pull) and lens bend, on both the sharp and the blurred picture
    const kd = useB ? B.distort / 100 * 0.25 : 0, br = useB && B.pull ? B.breathe / 100 : 0;
    const scale = br > 0 ? 1 - 0.06 * br * p : br < 0 ? 1 + 0.06 * br * (1 - p) : 1;
    const asp = W / H, rc2 = 0.25 * (asp * asp + 1), re2 = 0.25 * Math.min(asp * asp, 1), kn = 1 + kd * (kd > 0 ? rc2 : re2);
    pass(P.dofc, O, u => {
      bind(u, "tIn", 0, inp.t); bind(u, "tB", 1, half.t); bind(u, "tK", 2, K.t); gl.uniform2f(u.uHs, hw, hh);
      gl.uniform1i(u.uWarp, kd !== 0 || scale !== 1 ? 1 : 0); gl.uniform2f(u.uWasp, asp, 1); gl.uniform1f(u.uScale, scale); gl.uniform1f(u.uK, kd); gl.uniform1f(u.uKn, kn);
    });
    return O;
  }

  // 2b: each layer's Radial, Zoom or Directional blur on linear light inp (alpha = the film's highlight factor). Returns an fbo
  // (alpha 1). Strength 100: Radial turns 16 degrees, Zoom spans 35% of the distance to the point, Directional smears 15% of the height.
  const MOVES = { radial: 1, zoom: 2, directional: 3 };
  function runMove(R, L, inp, mat) {
    const W = R.W, H = R.H, a = Math.max(W, H), asp = [W / a, H / a], half = 0.5 * Math.hypot(W, H);
    let cur = inp, flip = 0;
    L.things.slice(0, MAXP).forEach((t, i) => {
      const f = partMove(L, i); if (!f || !mat) return;
      const k = MOVES[f.kind] || 3, s = f.amount / 100;
      const amt = k === 1 ? s * 0.28 : k === 2 ? s * 0.35 : s * 0.15 * H / a;
      const span = k === 3 ? s * 0.15 * H : amt * half;   // how far the farthest pixel is smeared, in pixels
      const N = Math.max(8, Math.min(96, Math.ceil(span / 1.5)));
      const out = need(R, flip ? "mv1" : "mv0", W, H); flip ^= 1;
      pass(P.pmove, out, u => {
        bind(u, "tIn", 0, cur.t); bind(u, "tMat", 1, mat.t0); bind(u, "tMat2", 2, mat.t1 || T.zero);
        gl.uniform1i(u.uC, i); gl.uniform1i(u.uKind, k); gl.uniform1i(u.uN, N); gl.uniform1f(u.uAmt, amt);
        gl.uniform1f(u.uAng, (f.angle || 0) * Math.PI / 180); gl.uniform2f(u.uCt, f.cx ?? 0.5, 1 - (f.cy ?? 0.5)); gl.uniform2f(u.uAsp, asp[0], asp[1]);
      });
      cur = out;
    });
    return cur;
  }

  // 2c: Detail and Sharpness on linear light inp (its alpha, the film's highlight factor, is kept). Returns an fbo.
  function runDetail(R, L, pl, inp, mat) {
    const W = R.W, H = R.H, s1 = Math.max(0.6, W / 1920), s2 = Math.max(1.6, 0.0035 * W), Rr = Math.min(64, Math.ceil(3 * s2));
    const A = need(R, "dl", W, H), B = need(R, "dg", W, H), G = need(R, "dg2", W, H), O = need(R, "dO", W, H);
    const pd = new Float32Array(8), ps = new Float32Array(8);
    if (mat && pl.partsDetail) L.things.slice(0, MAXP).forEach((t, i) => { if (partDetail(L, i)) { pd[i] = (t.adj.detail || 0) / 100; ps[i] = (t.adj.sharp || 0) / 100; } });
    const np = mat && pl.partsDetail ? 1 : 0, D = L.detail || { mid: 0, fine: 0 };
    pass(P.dlog, A, u => bind(u, "tIn", 0, inp.t));
    const gau = (out, src, dx, dy, first) => pass(P.dgau, out, u => { bind(u, "t", 0, src.t); gl.uniform2f(u.dir, dx, dy); gl.uniform1f(u.s1, s1); gl.uniform1f(u.s2, s2); gl.uniform1i(u.R, Rr); gl.uniform1i(u.first, first); });
    gau(B, A, 1 / W, 0, 1); gau(G, B, 0, 1 / H, 0);
    pass(P.ddet, O, u => {
      bind(u, "tIn", 0, inp.t); bind(u, "tB", 1, G.t); bind(u, "tMat", 2, mat ? mat.t0 : T.zero); bind(u, "tMat2", 3, mat ? mat.t1 : T.zero);
      gl.uniform1f(u.uMid, D.mid / 100); gl.uniform1f(u.uFine, D.fine / 100); gl.uniform1i(u.uNP, np); gl.uniform1fv(u.uPD, pd); gl.uniform1fv(u.uPS, ps);
    });
    return O;
  }

  // The fog's colour as the look sees it: a light grey (the fog colour, warmer or cooler) through the look's camera, film and
  // grade on a 4 x 4 rig (colour only: no grain, no neighbours; no curves, last colour table or amount, which come after the
  // fog in post). null when the look does not change colours there (then the fog colour is used as it is). Cached per look.
  const fogRGB = A => { const ft = A.fogWarm / 100 * 0.8, fw = [Math.pow(2, 0.32 * ft), 1, Math.pow(2, -0.42 * ft)], fy = fw[0] * 0.2126 + fw[1] * 0.7152 + fw[2] * 0.0722; return fw.map(v => 0.34 * v / fy); };
  function lookGrey(R, L) {
    if (!L.film.on && idle(L, "camera") && gradeIdle(L) && !lutOf(L)) return null;
    const key = JSON.stringify([L.camera, L.film, L.grade, L.lut, L.air.fogWarm]);
    let S = R.subs.__fog; if (S && S.fogKey === key && S.fogOut) return S.fogOut;
    if (!S) S = R.subs.__fog = rig(4, 4);
    const c = fogRGB(L.air).map(v => Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055))), px = new Uint8Array(64);
    for (let i = 0; i < 16; i++) px.set([c[0], c[1], c[2], 255], i * 4);
    gl.bindTexture(gl.TEXTURE_2D, T.fogSrc); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, px);
    S.fogOut = runChain(S, L, T.fogSrc, 1, null, { bake: true, noFinish: true, noPartLooks: true }); S.fogKey = key;
    return S.fogOut;
  }

  // the air's extras, before the post pass: glow round bright lights and light shafts (from a quarter-size linear copy of the
  // clean picture) and the blurred matte of the backlit layer. Each only when its slider is up.
  function runAir(R, L, pl, cleanIn, inMode, mat, hasD) {
    const W = R.W, H = R.H, A = L.air, out = {};
    if (A.glow > 0 || A.shafts > 0) {
      const qw = Math.ceil(W / 4), qh = Math.ceil(H / 4), q = need(R, "fq", qw, qh), tmp = need(R, "ft", qw, qh);
      pass(P.fdown, q, u => { bind(u, "t", 0, cleanIn); gl.uniform2f(u.px, 1 / W, 1 / H); gl.uniform1i(u.uIn, inMode === 0 ? 0 : 1); });
      if (A.glow > 0) { const g = need(R, "fg", qw, qh), s = 0.02 * qw; lblur(q, tmp, 1, 0, s, 0.45); lblur(tmp, g, 0, 1, s, 0); out.glow = g; }
      if (A.shafts > 0) {
        const hw = Math.ceil(W / 2), hh = Math.ceil(H / 2), sh = need(R, "fs", hw, hh);
        pass(P.fshaft, sh, u => { bind(u, "tQ", 0, q.t); bind(u, "tD", 1, hasD ? depthM.tex : T.black); gl.uniform2f(u.uL, A.lx, 1 - A.ly); gl.uniform2f(u.uAsp, W / H, 1);
          gl.uniform1i(u.uN, 48); gl.uniform1i(u.uHasD, hasD ? 1 : 0); gl.uniform1f(u.uThr, 0.45); });
        out.shaft = sh;
      }
    }
    if (pl.rim >= 0 && mat) {
      const t = matTex(mat, pl.rim), a = need(R, "fr1", mat.w, mat.h), b = need(R, "fr2", mat.w, mat.h), s = 12 * W / REF_W * mat.w / W;   // 12 px at 1280
      const sg = [s, s, s, s], stp = Math.max(1, 3 * s / 40), Rr = Math.min(40, Math.ceil(3 * s / stp));
      pass(P.mblur, a, u => { bind(u, "t", 0, t); gl.uniform2f(u.dir, 1 / mat.w, 0); gl.uniform4fv(u.sig, sg); gl.uniform4f(u.inv, 0, 0, 0, 0); gl.uniform4f(u.gam, 1, 1, 1, 1); gl.uniform1i(u.R, Rr); gl.uniform1f(u.stp, stp); });
      pass(P.mblur, b, u => { bind(u, "t", 0, a.t); gl.uniform2f(u.dir, 0, 1 / mat.h); gl.uniform4fv(u.sig, sg); gl.uniform4f(u.inv, 0, 0, 0, 0); gl.uniform4f(u.gam, 1, 1, 1, 1); gl.uniform1i(u.R, Rr); gl.uniform1f(u.stp, stp); });
      out.rim = b;
    }
    return out;
  }

  // stage 5's mattes for this rig (also wanted by the matte view)
  // A part's matte source: a video (setMatteSource), a frame of a mask file (setMatteFrame), or the distances (kind 4).
  // Size: half the working size when any part has a mask from a file (AI masks have fine edges), else a quarter.
  const fileMatte = m => !!(m && (m.frame || m.depth));
  // Up to eight parts: parts 0..3 in the four channels of one texture, 4..7 in a second one. Returns {t0, t1, w, h} (t1 is a
  // black texture when there are four parts or fewer). A part inside another one, and a "Behind this" layer, go through mnest.
  function runMattes(R, L, src) {
    const TH = L.things.slice(0, MAXP), n = TH.length;
    const fine = TH.some(t => t.on && (t.kind === "mask" || t.kind === "depth") && fileMatte(mattes.get(t.id)));
    const mw = Math.max(16, Math.round(R.W / (fine ? 2 : 4))), mh = Math.max(8, Math.round(mw * R.H / R.W));
    const par = new Int32Array(8).fill(-1), beh = new Int32Array(8).fill(-1);
    TH.forEach((t, i) => {
      if (t.parent) { const p = TH.findIndex(x => x.id === t.parent); if (p >= 0 && p < i) par[i] = p; }
      if (t.behind) { const q = TH.findIndex(x => x.id === t.behind); if (q >= 0 && q !== i) beh[i] = q; }
    });
    const nest = par.some(v => v >= 0) || beh.some(v => v >= 0), groups = n > 4 ? 2 : 1, outs = [];
    for (let g = 0; g < groups; g++) {
      const A = need(R, g ? "m1b" : "m1", mw, mh), B = need(R, "m2", mw, mh);
      const kinds = [0, 0, 0, 0], key = new Float32Array(16), rng = new Float32Array(16), shp = new Float32Array(16), shq = new Float32Array(12), sig = [0, 0, 0, 0], inv = [0, 0, 0, 0], gam = [1, 1, 1, 1];
      const masks = [null, null, null, null];
      TH.slice(g * 4, g * 4 + 4).forEach((t, i) => {
        if (!t.on && !TH.some(x => x.parent === t.id || x.behind === t.id)) return;   // a hidden part still gives its shape to what sits inside it
        if (t.kind === "area") kinds[i] = 2;
        else if (t.kind === "mask" || t.kind === "depth") {
          const m = mattes.get(t.id);
          if (m && m.depth) { if (depthM && depthM.tex) { kinds[i] = 4; const r = t.range || {};
            let near = r.near ?? THING_RANGE.near[3];
            if (t.behind) near = Number.isFinite(m.near) ? Math.min(1, m.near + near) : 2;   // behind a part: from just behind it (unknown: nothing)
            rng.set([near, r.far ?? THING_RANGE.far[3], r.soft ?? THING_RANGE.soft[3], 0], i * 4); } }
          else if (m && m.tex) { kinds[i] = 3; masks[i] = m.tex; }
        }
        else if (t.key) { kinds[i] = 1; key.set([t.key.h, t.key.hw, t.key.soft, 0], i * 4); rng.set([t.key.s0, t.key.s1, t.key.l0, t.key.l1], i * 4); }
        if (t.shape) { shp.set([t.shape.cx, t.shape.cy, t.shape.rx, t.shape.ry], i * 4); shq.set([t.shape.rot, t.shape.soft, 1], i * 3); }
        if (kinds[i] === 2 && !t.shape) shq.set([0, 0, 0], i * 3);
        sig[i] = 0.5 + t.feather * 0.03 * mw; inv[i] = t.invert && kinds[i] ? 1 : 0; gam[i] = Math.pow(2, -1.5 * (t.edge || 0));
      });
      pass(P.matte, A, u => {
        bind(u, "tIn", 0, src); for (let i = 0; i < 4; i++) bind(u, "tK" + i, 1 + i, masks[i] || T.black); bind(u, "tD", 5, depthM && depthM.tex ? depthM.tex : T.black);
        gl.uniform1iv(u.uKind, kinds); gl.uniform4fv(u.uKey, key); gl.uniform4fv(u.uRng, rng); gl.uniform4fv(u.uShp, shp); gl.uniform3fv(u.uShq, shq); gl.uniform2f(u.uSz, R.W, R.H);
      });
      const smax = Math.max(...sig), stp = Math.max(1, 3 * smax / 40), Rr = Math.min(40, Math.ceil(3 * smax / stp));  // wide feathers: spaced taps, never cut short
      pass(P.mblur, B, u => { bind(u, "t", 0, A.t); gl.uniform2f(u.dir, 1 / mw, 0); gl.uniform4fv(u.sig, sig); gl.uniform4f(u.inv, 0, 0, 0, 0); gl.uniform4f(u.gam, 1, 1, 1, 1); gl.uniform1i(u.R, Rr); gl.uniform1f(u.stp, stp); });
      pass(P.mblur, A, u => { bind(u, "t", 0, B.t); gl.uniform2f(u.dir, 0, 1 / mh); gl.uniform4fv(u.sig, sig); gl.uniform4fv(u.inv, inv); gl.uniform4fv(u.gam, gam); gl.uniform1i(u.R, Rr); gl.uniform1f(u.stp, stp); });
      outs.push(A);
    }
    let t0 = outs[0].t, t1 = outs[1] ? outs[1].t : T.zero;
    if (nest) {
      const N0 = need(R, "mn0", mw, mh), N1 = groups > 1 ? need(R, "mn1", mw, mh) : null;
      for (const [g, out] of [[0, N0], [1, N1]]) { if (!out) continue;
        pass(P.mnest, out, u => { bind(u, "tA", 0, t0); bind(u, "tB", 1, t1); gl.uniform1iv(u.uPar, par); gl.uniform1iv(u.uBeh, beh); gl.uniform1i(u.uG, g); }); }
      t0 = N0.t; if (N1) t1 = N1.t;
    }
    R.matteOk = true;
    return { t0, t1, w: mw, h: mh };
  }
  /** The matte texture that holds part i, and its channel. */
  const matTex = (mat, i) => (i < 4 ? mat.t0 : mat.t1);

  // The whole chain for one rig. src: the source texture (code values, bottom row first). Leaves the result (code values) in R.t.O.
  function runChain(R, L, src, seed, frame, opt = {}) {
    const box = { restore() {} };
    try { return runChainIn(R, L, src, seed, frame, opt, box); } finally { box.restore(); }
  }
  function runChainIn(R, L, src, seed, frame, opt, box) {
    const W = R.W, H = R.H, pl = plan(L, opt.bake), F = L.film;
    const [wx, wy, fl] = F.on && !opt.bake && opt.shake !== false ? shake(frame) : [0, 0, 0];
    const wuv = [wx * F.weave * 0.0025, wy * F.weave * 0.0025];
    let lightTex = null, inMode = 0, shK = 0;
    // the parts' mattes come first: the air stage (relight) needs them
    let mat = null;
    const keepClear = new Int32Array(8);
    if (pl.fog) L.things.slice(0, MAXP).forEach((t, i) => { keepClear[i] = t && t.mask && t.mask.type === "ai" && partOn(L.things, i) ? 1 : 0; });
    const aiMask = !opt.bake && !opt.noLast && Number.isFinite(frame) && aiList.some(a => a.mask && a.amount > 0 && frame >= a.start && frame < a.end);
    if (aiMask || pl.things || pl.light || opt.wantMatte || keepClear.some(Boolean) || pl.blurMat || pl.partsMove || pl.partsDetail || pl.rim >= 0 || pl.partsFilm || pl.partsLens) mat = runMattes(R, L, src);
    if (!opt.bake && !opt.noLast) src = runAi(R, L, src, mat, frame);
    if (!opt.bake && !opt.noLast && opt.shake !== false) { const cp = camPrep(R, L, src, mat, frame); src = cp.src; mat = cp.mat; box.restore = cp.restore; }
    // a layer's own film and lens values (round 4), per matte channel
    const pv = k => { const a = new Float32Array(8); if (mat) L.things.slice(0, MAXP).forEach((t, i) => { if (t.film && !t.look && partOn(L.things, i)) a[i] = t.film[k]; }); return a; };
    if (pl.pre) {
      const Lt = need(R, "L", W, H);
      const t = L.camera.temp / 100, g = L.camera.tint / 100;
      const wb = [Math.pow(2, 0.32 * t + 0.10 * g), Math.pow(2, -0.18 * g), Math.pow(2, -0.42 * t + 0.10 * g)];
      const y = wb[0] * 0.2126 + wb[1] * 0.7152 + wb[2] * 0.0722;
      const phi = pv("hi").map(v => v / 100 * 3);
      const prePass = (out, inp) => pass(P.pre, out, u => {
        bind(u, "tIn", 0, inp); bind(u, "tLut", 1, pl.lutFirst ? pl.lut.tex : T.zero3, gl.TEXTURE_3D);
        bind(u, "tMat", 2, mat ? mat.t0 : T.zero); bind(u, "tMat2", 3, mat ? mat.t1 : T.zero); gl.uniform1i(u.uNPH, pl.partsHi && mat ? 1 : 0); gl.uniform1fv(u.uPHi, phi);
        gl.uniform1i(u.uLutOn, pl.lutFirst ? 1 : 0); gl.uniform1f(u.uLutA, L.lut.amount / 100); gl.uniform1f(u.uLutN, pl.lutFirst ? pl.lut.size : 2);
        gl.uniform1f(u.uHi, F.on ? F.hi : 0); gl.uniform1f(u.uGain, Math.pow(2, L.camera.exposure)); gl.uniform2fv(u.uWv, wuv);
        gl.uniform3f(u.uWB, wb[0] / y, wb[1] / y, wb[2] / y);
      });
      prePass(Lt, src);
      lightTex = Lt;
      let lightBoost = 1;
      if (pl.light) {
        const La = need(R, "La", W, H), lOn = new Int32Array(8), la = new Float32Array(32), lb = new Float32Array(32), box = new Float32Array(32);
        if (pl.light && mat) L.things.slice(0, MAXP).forEach((t, i) => {
          if (!lightOn(t) || !partOn(L.things, i)) return;
          const g = t.light, r = g.dir * Math.PI / 180, b = boxOf(t);
          lOn[i] = 1; la.set([Math.cos(r), Math.sin(r), 0.1 + 0.9 * g.soft / 100, g.amount / 100], i * 4); lb.set([g.dark / 100, g.warm / 100, 0, 0], i * 4); box.set(b, i * 4);
          lightBoost = Math.max(lightBoost, 1 + 1.2 * g.amount / 100);
        });
        pass(P.air, La, u => {
          bind(u, "tIn", 0, Lt.t); bind(u, "tMat", 2, mat ? mat.t0 : T.zero); bind(u, "tMat2", 3, mat ? mat.t1 : T.zero);
          gl.uniform1iv(u.uLOn, lOn); gl.uniform4fv(u.uLA, la); gl.uniform4fv(u.uLB, lb); gl.uniform4fv(u.uBox, box);
        });
        lightTex = La;
      }
      if (pl.blur) lightTex = runBlur(R, L, pl, lightTex, mat, frame);   // 2a lens blur, before the lens's glow
      if (pl.partsMove) lightTex = runMove(R, L, lightTex, mat);           // 2b a layer's Radial, Zoom or Directional blur
      if (pl.detail) lightTex = runDetail(R, L, pl, lightTex, mat);        // 2c Detail and Sharpness
      if (pl.lens) {
        // glow, mist and streak start from a quarter-size copy. A small rig (a thumbnail) builds that copy at the big picture's
        // size (opt.lensBase), so what counts as "bright" is judged on the same detail as on the screen.
        let base = Lt, BW = W, BH = H; const lb = opt.lensBase;
        if (lb && lb.W > W) { BW = lb.W; BH = lb.H; base = need(R, "Lb", BW, BH); prePass(base, lb.tex); }
        const Ln = L.lens, qw = Math.ceil(BW / 4), qh = Math.ceil(BH / 4), q = need(R, "lq", qw, qh), tmp = need(R, "lt", qw, qh);
        pass(P.qdown, q, u => { bind(u, "t", 0, base.t); gl.uniform2f(u.px, 1 / BW, 1 / BH); });
        let G = null, M = null, S = null, G2 = null, S2 = null;
        const pg = pv("glow").map(v => v / 100), pm = pv("mist").map(v => v / 100), ps = pv("streak").map(v => v / 100), npl = pl.partsLens && mat;
        const anyG = npl && pg.some(v => v > 0), anyM = npl && pm.some(v => v > 0), anyS = npl && ps.some(v => v > 0), gs = (0.003 + 0.045 * Ln.glowSize / 100) * qw;
        if (Ln.glow > 0 || Ln.mist > 0 || anyM) { G = need(R, "lg", qw, qh); lblur(q, tmp, 1, 0, gs, 0.45); lblur(tmp, G, 0, 1, gs, 0); }
        if (Ln.mist > 0 || anyM) { M = need(R, "lm", qw, qh); const s = 0.02 * qw; lblur(q, tmp, 1, 0, s, 0); lblur(tmp, M, 0, 1, s, 0); }
        // streaks: three blurs along the line, each made from the one before, so wide steps never show as dots; together a bright
        // core with a tail that runs far out
        let K = null, KW = null;
        const streakOf = (name, all, w) => {
          const a = need(R, "ss0", qw, qh), b1 = need(R, "ss1", qw, qh), b2 = need(R, "ss2", qw, qh), b3 = need(R, "ss3", qw, qh), out = need(R, name, qw, qh);
          if (!K) { K = need(R, "sk", qw, qh); KW = need(R, "skw", qw, qh); pass(P.skey, K, u => bind(u, "t", 0, q.t)); lblur(K, tmp, 1, 0, 0.032 * qw, 0); lblur(tmp, KW, 0, 1, 0.032 * qw, 0); }
          pass(P.ssrc, a, u => { bind(u, "t", 0, q.t); bind(u, "tK", 1, K.t); bind(u, "tW", 2, KW.t); bind(u, "tMat", 3, mat ? mat.t0 : T.zero); bind(u, "tMat2", 4, mat ? mat.t1 : T.zero);
            gl.uniform1f(u.uS, all ? 1 : -1); gl.uniform1fv(u.uW, w); gl.uniform1f(u.py, qw / 320 / qh); });
          lblur(a, tmp, 0, 1, 0.5, 0); lblur(tmp, b1, 1, 0, 0.011 * qw, 0); lblur(b1, b2, 1, 0, 0.045 * qw, 0); lblur(b2, b3, 1, 0, 0.16 * qw, 0);
          pass(P.sadd, out, u => { bind(u, "a", 0, b1.t); bind(u, "b", 1, b2.t); bind(u, "c", 2, b3.t); });
          return out;
        };
        if (Ln.streak > 0) S = streakOf("ls", true, ps);
        const qbp = (out, w, thr) => pass(P.qbp, out, u => { bind(u, "t", 0, q.t); bind(u, "tMat", 1, mat.t0); bind(u, "tMat2", 2, mat.t1); gl.uniform1fv(u.uW, w); gl.uniform1f(u.thr, thr); });
        if (anyG) { const w = need(R, "lqg", qw, qh); qbp(w, pg, 0.45); G2 = need(R, "lg2", qw, qh); lblur(w, tmp, 1, 0, gs, 0); lblur(tmp, G2, 0, 1, gs, 0); }
        if (anyS) S2 = streakOf("ls2", false, ps);
        const L2 = need(R, "L2", W, H);
        pass(P.lens, L2, u => {
          bind(u, "tL", 0, lightTex.t); bind(u, "tG", 1, G ? G.t : T.zero); bind(u, "tM", 2, M ? M.t : T.zero); bind(u, "tS", 3, S ? S.t : T.zero);
          bind(u, "tG2", 4, G2 ? G2.t : T.zero); bind(u, "tS2", 5, S2 ? S2.t : T.zero); bind(u, "tMat", 6, mat ? mat.t0 : T.zero); bind(u, "tMat2", 7, mat ? mat.t1 : T.zero);
          gl.uniform1i(u.uNPL, npl ? 1 : 0); gl.uniform1fv(u.uPM, pm);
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
      const mx = k => Math.max(0, ...pv(k)) / 100;   // a layer's own lens adds headroom too
      const head = lightBoost * Math.pow(2, Math.max(0, L.camera.exposure)) * (1 + (pl.lens ? (L.lens.glow / 100 + mx("glow")) * 0.6 + Math.min(1, L.lens.mist / 100 + mx("mist")) * 0.3 + (L.lens.streak / 100 + mx("streak")) * 0.5 : 0));
      shK = Math.max(0, Math.min(1, Math.log2(head)));
    }
    let filmOut = null, filmClean = null;
    if (F.on) {
      const st = D.stocks[F.stock], pitch = FORMATS[F.format][1] * 1000 / Math.max(W, 1);
      const E = need(R, "E", W, H), A = need(R, "A", W, H), B = need(R, "B", W, H), C = need(R, "C", W, H);
      const qw = Math.ceil(W / 4), qh = Math.ceil(H / 4), q1 = need(R, "q1", qw, qh), q2 = need(R, "q2", qw, qh);
      const gain = Math.pow(2, F.stops + fl * F.flicker * 0.12);
      if (lightTex) pass(P.expoL, E, u => { bind(u, "tIn", 0, lightTex.t); bind(u, "tL", 1, T.expo, gl.TEXTURE_3D); gl.uniform1f(u.uGain, gain); leakU(u, opt.bake ? { on: false } : F, frame, W, H); });
      else pass(P.expo, E, u => { bind(u, "tIn", 0, src); bind(u, "tL", 1, T.expo, gl.TEXTURE_3D); gl.uniform1f(u.uGain, gain); gl.uniform1f(u.uHi, F.hi); gl.uniform2fv(u.uWv, wuv); leakU(u, opt.bake ? { on: false } : F, frame, W, H); });
      if (opt.bake) {
        // colour only: no grain, no halation, no neighbours (a flat field of each colour)
        pass(P.grain, A, u => { bind(u, "tE", 0, E.t); bind(u, "tH", 1, T.zero); bind(u, "tMV", 2, st.tMV); gl.uniform1f(u.uRho, st.rho || 0); gl.uniform3fv(u.uMono, st.mono || [0, 0, 0]); gl.uniform3f(u.uHal, 0, 0, 0); gl.uniform1f(u.uHalF, 0); gl.uniform1i(u.uNPF, 0); bind(u, "tMat", 3, T.zero); bind(u, "tMat2", 4, T.zero);
          gl.uniform1f(u.uArea, pitch * pitch); gl.uniform1f(u.uPush, F.push); gl.uniform1f(u.uGrain, 0); gl.uniform1ui(u.uSeed, 1); wearU(u, null); });
        pass(P.fin, E, u => finU(u, A, A, st, F));
      } else {
        // one blur for the film's softness and its grain (it stands for the light scatter too: 4 um is about what both made before)
        const cf = cloudFit(st.cloud_um, pitch), cl = [cf[0], cf[0], cf[0]];
        if (pl.fog) {
          // the same film without grain and halation: the fog works on this, and the grain and halation of the real pass are
          // laid back over the fog in post (atmosphere after the film's tone, before its grain)
          filmClean = need(R, "E0", W, H);
          pass(P.grain, A, u => { bind(u, "tE", 0, E.t); bind(u, "tH", 1, T.zero); bind(u, "tMV", 2, st.tMV); gl.uniform1f(u.uRho, st.rho || 0); gl.uniform3fv(u.uMono, st.mono || [0, 0, 0]); gl.uniform3f(u.uHal, 0, 0, 0); gl.uniform1f(u.uHalF, 0); gl.uniform1i(u.uNPF, 0); bind(u, "tMat", 3, T.zero); bind(u, "tMat2", 4, T.zero);
            gl.uniform1f(u.uArea, pitch * pitch); gl.uniform1f(u.uPush, F.push); gl.uniform1f(u.uGrain, 0); gl.uniform1ui(u.uSeed, 1); wearU(u, null); });
          blur(A, B, C, cl, pitch);
          blur(C, B, A, [st.dir_sigma_um, st.dir_sigma_um, st.dir_sigma_um], pitch);
          pass(P.fin, filmClean, u => finU(u, C, A, st, F));
        }
        pass(P.down, q1, u => { bind(u, "t", 0, E.t); gl.uniform2f(u.px, 1 / W, 1 / H); });
        blur(q1, q2, q1, [st.hal_sigma_um[0], st.hal_sigma_um[1], 1], pitch, W / q1.w);
        const pgr = pv("grain").map(v => v / 100), pha = pv("hal").map(v => v / 100), npf = pl.partsFilm && mat ? 1 : 0;
        pass(P.grain, A, u => { bind(u, "tE", 0, E.t); bind(u, "tH", 1, q1.t); bind(u, "tMV", 2, st.tMV); gl.uniform1f(u.uRho, st.rho || 0); gl.uniform3fv(u.uMono, st.mono || [0, 0, 0]); gl.uniform3fv(u.uHal, st.halation); gl.uniform1f(u.uHalF, F.hal);
          bind(u, "tMat", 3, mat ? mat.t0 : T.zero); bind(u, "tMat2", 4, mat ? mat.t1 : T.zero); gl.uniform1i(u.uNPF, npf); gl.uniform1fv(u.uPGr, pgr); gl.uniform1fv(u.uPHa, pha);
          gl.uniform1f(u.uArea, pitch * pitch / cf[1]); gl.uniform1f(u.uPush, F.push); gl.uniform1f(u.uGrain, F.grain); gl.uniform1ui(u.uSeed, seed >>> 0); wearU(u, F, W, H, frame); });
        blur(A, B, C, cl, pitch);
        blur(C, B, A, [st.dir_sigma_um, st.dir_sigma_um, st.dir_sigma_um], pitch);
        pass(P.fin, E, u => { finU(u, C, A, st, F); wearU(u, F, W, H, frame); });
      }
      filmOut = E; inMode = 2;
    }
    // parts that carry a look of their own: mixed in after the finished picture
    const own = [];
    if (mat && pl.things && !opt.noPartLooks) L.things.slice(0, MAXP).forEach((t, i) => { if (partOn(L.things, i) && t.look && partLooks[t.look]) own.push(i); });
    const O = need(R, own.length ? "Op" : "O", W, H);
    const G = L.grade, gradeOn = !gradeIdle(L);
    const postIn = filmOut ? filmOut.t : lightTex ? lightTex.t : src, cleanIn = filmClean ? filmClean.t : postIn;
    const hasD = !!(depthM && depthM.tex), A = L.air, fx = pl.fog ? runAir(R, L, pl, cleanIn, inMode, mat, hasD) : {};
    const fogT = pl.fog ? lookGrey(R, L) : null;
    pass(P.post, O, u => {
      bind(u, "tIn", 0, postIn); bind(u, "tSrc", 1, src);
      bind(u, "tC", 6, cleanIn); bind(u, "tD", 7, hasD ? depthM.tex : T.black);
      bind(u, "tFG", 8, fx.glow ? fx.glow.t : T.zero); bind(u, "tFS", 9, fx.shaft ? fx.shaft.t : T.zero); bind(u, "tRim", 10, fx.rim ? fx.rim.t : T.zero);
      gl.uniform1i(u.uHasD, hasD ? 1 : 0); gl.uniform1i(u.uFog, pl.fog ? 1 : 0); gl.uniform1i(u.uHasC, filmClean ? 1 : 0);
      gl.uniform1iv(u.uKeep, mat ? keepClear : new Int32Array(8));
      const wq = A.fogWarm / 100; gl.uniform3fv(u.uFogC, fogRGB(A));
      bind(u, "tFogT", 11, fogT ? fogT.t : T.zero); gl.uniform1i(u.uFogT, fogT ? 1 : 0);
      gl.uniform3f(u.uExt, 1 - 0.04 * wq, 1, 1 + 0.06 * wq); gl.uniform3f(u.uIns, 1 - 0.04 * wq, 1, 1 + 0.06 * wq);   // warm fog takes a little more blue
      gl.uniform1f(u.uFogA, A.fog / 100); gl.uniform1f(u.uStart, A.fogStart / 100); gl.uniform1f(u.uHaze, A.haze / 100);
      gl.uniform1f(u.uHt, A.height / 100); gl.uniform1f(u.uHz, A.horizon / 100); gl.uniform1f(u.uPatch, A.patch / 100);
      gl.uniform1f(u.uTime, Number.isFinite(frame) ? frame / 24 : 0); gl.uniform2f(u.uLp, A.lx, A.ly); gl.uniform1f(u.uToL, A.toLight / 100);
      gl.uniform1f(u.uGlowF, fx.glow ? A.glow / 100 : 0); gl.uniform1f(u.uShaft, fx.shaft ? A.shafts / 100 : 0);
      gl.uniform1i(u.uRimCh, fx.rim ? pl.rim : -1); gl.uniform1f(u.uRimA, A.rim / 100);
      const nn = L.nf.near, nr = L.nf.far;
      gl.uniform1i(u.uNF, pl.nf && hasD ? 1 : 0); gl.uniform2f(u.uNS, L.nf.split, L.nf.soft);
      gl.uniform4f(u.uNA, nn.exposure, nn.contrast / 100, nn.temp / 100, nn.tint / 100); gl.uniform2f(u.uNB, nn.sat / 100, 0);
      gl.uniform4f(u.uFA, nr.exposure, nr.contrast / 100, nr.temp / 100, nr.tint / 100); gl.uniform2f(u.uFB, nr.sat / 100, 0);
      bind(u, "tCurve", 2, straightCurves(L) ? T.zero : curveTexFor(R, L)); bind(u, "tMat", 3, mat ? mat.t0 : T.zero); bind(u, "tMat2", 5, mat ? mat.t1 : T.zero);
      bind(u, "tLut", 4, pl.lutLast ? pl.lut.tex : T.zero3, gl.TEXTURE_3D);
      gl.uniform1i(u.uIn, inMode); gl.uniform1f(u.uShK, shK);
      gl.uniform1i(u.uGrade, gradeOn ? 1 : 0); gl.uniform1i(u.uCurves, straightCurves(L) || opt.noFinish ? 0 : 1);
      gl.uniform1i(u.uLutOn, pl.lutLast && !opt.noFinish ? 1 : 0); gl.uniform1f(u.uLutA, L.lut.amount / 100); gl.uniform1f(u.uLutN, pl.lutLast ? pl.lut.size : 2);
      gl.uniform1f(u.uAmount, opt.noFinish ? 1 : L.amount / 100); gl.uniform1f(u.uNoise, opt.bake ? 0 : G.noise / 100 * W / REF_W); gl.uniform1ui(u.uSeed, seed >>> 0);
      gl.uniform4f(u.uTone, G.contrast / 100, G.blacks / 100, G.shadows / 100, G.whites / 100); gl.uniform1f(u.uHighs, G.highlights / 100);
      gl.uniform1f(u.uSat, G.sat / 100); gl.uniform1f(u.uVib, G.vibrance / 100); gl.uniform1f(u.uBal, G.wheelBalance / 100);
      const wh = []; for (const w of ["shadows", "mids", "highs"]) { const x = G.wheels[w]; wh.push(x.h * Math.PI / 180, x.a / 100, x.l / 100); }
      gl.uniform3fv(u.uWh, wh);
      const bd = [], bc = []; for (const [b, h] of BANDS) { const x = G.bands[b]; bd.push(x.h / 100, x.s / 100, x.l / 100); bc.push(h); }
      gl.uniform3fv(u.uBand, bd); gl.uniform1fv(u.uBandC, bc);
      gl.uniform1f(u.uMono, G.mono / 100); gl.uniform1f(u.uTwo, G.twoStrip / 100);
      let mw = [G.monoR, G.monoG, G.monoB], ms = mw[0] + mw[1] + mw[2]; if (Math.abs(ms) < 5) ms = 5 * Math.sign(ms || 1); gl.uniform3f(u.uMonoW, mw[0] / ms, mw[1] / ms, mw[2] / ms);
      // things
      const on = new Int32Array(8), ta = new Float32Array(32), tb = new Float32Array(16);
      if (mat && pl.things) L.things.slice(0, MAXP).forEach((t, i) => { if (!partOn(L.things, i) || own.includes(i)) return; on[i] = 1; const a = t.adj; ta.set([a.exposure, a.contrast / 100, a.temp / 100, a.tint / 100], i * 4); tb.set([a.sat / 100, a.hue], i * 2); });
      gl.uniform1i(u.uNthing, on.some(Boolean) ? 1 : 0); gl.uniform1iv(u.uTOn, on); gl.uniform4fv(u.uTA, ta); gl.uniform2fv(u.uTB, tb);
      // bars
      let bx = 1, by = 1; if (L.frame.bars !== "none" && !opt.bake) { const r = parseFloat(L.frame.bars), pr = W / H; if (r > pr) by = pr / r; else bx = r / pr; }
      gl.uniform2f(u.uBars, bx, by); gl.uniform2f(u.uSz, W, H);
      gl.uniform1f(u.uSkin, idle(L, "skin") || opt.noFinish ? 0 : L.grade.skinKeep / 100);
    });
    R.lastMatte = mat;
    if (!own.length) return O;
    // inside each such part: the whole picture again with the part's look (the shot's bars and air kept, no parts of its own
    // apart from this part's relight), its six changes on top, mixed in by the part's matte
    let cur = O;
    own.forEach((i, n) => {
      const t = L.things[i], L2 = normalize(partLooks[t.look]);
      L2.frame.bars = L.frame.bars; L2.air = JSON.parse(JSON.stringify(L.air));
      L2.things = lightOn(t) ? [Object.assign({}, t, { look: undefined, film: undefined, fx: undefined, invert: t.invert, adj: { exposure: 0, contrast: 0, temp: 0, tint: 0, sat: 0, hue: 0 } })] : [];
      const S = R.subs[t.look] && R.subs[t.look].W === W && R.subs[t.look].H === H ? R.subs[t.look] : (freeRig(R.subs[t.look]), R.subs[t.look] = rig(W, H));
      const B = runChain(S, L2, src, seed, frame, Object.assign({}, opt, { noPartLooks: true, wantMatte: false, noLast: true }));
      const out = need(R, n === own.length - 1 ? "O" : (n % 2 ? "Oq" : "Or"), W, H), a = t.adj;
      pass(P.pmix, out, u => {
        bind(u, "tA", 0, cur.t); bind(u, "tB", 1, B.t); bind(u, "tMat", 2, matTex(mat, i)); gl.uniform1i(u.uCh, i);
        const adj = a.exposure || a.contrast || a.temp || a.tint || a.sat || a.hue; gl.uniform1i(u.uAdj, adj ? 1 : 0);
        gl.uniform4f(u.uTA, a.exposure, a.contrast / 100, a.temp / 100, a.tint / 100); gl.uniform2f(u.uTB, a.sat / 100, a.hue);
      });
      cur = out;
    });
    return cur;
  }
  // the centre and half size of a part's box in texture space (y up); the whole picture when the mask has no box
  function boxOf(t) {
    const m = mattes.get(t.id), b = m && m.frame && m.frame.box, fw = m && m.frame ? m.frame.width : 0, fh = m && m.frame ? m.frame.height : 0;
    if (!Array.isArray(b) || b.length < 4) return [0.5, 0.5, 0.5, 0.5];
    const k = b.every(v => Math.abs(v) <= 1.0001) ? [1, 1] : [fw || 1, fh || 1];
    const x0 = b[0] / k[0], y0 = b[1] / k[1], x1 = b[2] / k[0], y1 = b[3] / k[1];
    return [(x0 + x1) / 2, 1 - (y0 + y1) / 2, Math.max(0.02, (x1 - x0) / 2), Math.max(0.02, (y1 - y0) / 2)];
  }
  /** The print wear's uniforms (zero unless on: GL keeps a program's uniforms between draws). */
  function wearU(u, F, W, H, frame) {
    const on = F && F.on && (F.dust > 0 || F.scratch > 0 || F.hair > 0);
    gl.uniform3f(u.uWear, on ? F.dust : 0, on ? F.scratch : 0, on ? F.hair : 0);
    gl.uniform2f(u.uWSz, W || 1, H || 1); gl.uniform1f(u.uWUm, (F && FORMATS[F.format] ? FORMATS[F.format][1] : 24.89) * 1000 / (W || REF_W)); gl.uniform1f(u.uWFr, Number.isFinite(frame) ? frame : 0);
  }
  function finU(u, Dt, Bt, st, S) {
    wearU(u, null);
    const pr = printOf(S), ps = pr && pr.stocks[S.stock];
    bind(u, "tD", 0, Dt.t); bind(u, "tB", 1, Bt.t); bind(u, "tPC", 2, ps ? ps.tPC : st.tPC); bind(u, "tN2P", 3, ps ? pr.tN2P : T.n2p, gl.TEXTURE_3D); bind(u, "tPJ", 4, ps ? pr.tPJ : T.proj, gl.TEXTURE_3D); bind(u, "tNG", 5, T.neg, gl.TEXTURE_3D);
    gl.uniformMatrix3fv(u.uW, true, D.dir_W.flat()); gl.uniformMatrix3fv(u.uKp, true, D.K_proj.flat()); gl.uniformMatrix3fv(u.uKn, true, D.K_neg.flat());
    gl.uniform1f(u.uBeta, st.dir_beta); gl.uniform1f(u.uBleach, S.bleach); gl.uniform1f(u.uDisp, 1.5); gl.uniform3fv(u.uLnL, lnLights(st, S)); gl.uniform1i(u.uNeg, 0); gl.uniform1i(u.uMonoP, st.mono ? 1 : 0);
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
    const mch = view.matte >= 0 && view.matte < MAXP && main.lastMatte ? view.matte : -1, show = view.show === "depth" ? 1 : 0;
    pass(P.disp, null, u => {
      bind(u, "tA", 0, pinTex || main.t.O.t); bind(u, "tB", 1, inTex); bind(u, "tMat", 2, mch >= 0 ? matTex(main.lastMatte, mch) : T.zero);
      bind(u, "tD", 3, depthM && depthM.tex ? depthM.tex : T.black); gl.uniform1i(u.show, show || (mch >= 0 ? 2 : 0)); gl.uniform1i(u.hasD, depthM && depthM.tex ? 1 : 0);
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
  function makeMatteTex(m) {
    if (m.depth) { m.ver++; return; }
    if (m.frame) { m.tex = frameTex(m.frame, m.tex); m.ver++; return; }
    m.tex = tex2(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); m.stamp = -1; try { if (!isVideo(m.el) || m.el.readyState >= 2) upload(m.tex, m.el, true); } catch (e) { } m.ver++;
  }
  // a frame of a mask file (top row first, u8) or of distances (f16 as u16 bits) -> a one-channel texture, bottom row first like the source
  function frameTex(f, old) {
    const w = f.width | 0, h = f.height | 0, f16 = f.format === "f16", src = f.data;
    const flip = f16 ? new Uint16Array(w * h) : new Uint8Array(w * h);
    for (let y = 0; y < h; y++) flip.set(src.subarray((h - 1 - y) * w, (h - y) * w), y * w);
    const t = old || gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (f16) gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, w, h, 0, gl.RED, gl.HALF_FLOAT, flip);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, flip);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }
  const okFrame = f => f && typeof f === "object" && f.width > 0 && f.height > 0 && f.data && f.data.length >= f.width * f.height && (f.format === "u8" || f.format === "f16");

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
      inTex = null; if (pinTex) { gl.deleteTexture(pinTex); pinTex = null; }
      if (srcEl) { inTex = tex2(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); try { if (!isVideo(srcEl) || srcEl.readyState >= 2) upload(inTex, srcEl, true); } catch (e) { } vidStamp = -1; srcVer++; }
      for (const l of luts.values()) l.tex = makeLut3(l.table);
      for (const m of mattes.values()) { m.tex = null; makeMatteTex(m); }
      for (const m of aiTex.values()) { m.tex = tex2(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); m.stamp = -1; }
      if (depthM) depthM.tex = frameTex(depthM.frame, null);
      lost = false; chainKey = ""; lookVer++; restores++;
      engine.render(lastOpts);
      try { canvas.dispatchEvent(new CustomEvent("engine-restored")); } catch (x) { }
    } catch (e) { console.error("engine: could not start again after the graphics card was reset", e); }
  }
  canvas.addEventListener("webglcontextlost", onLost, false);
  canvas.addEventListener("webglcontextrestored", onRestored, false);

  const engine = {
    get info() { const m = main && main.lastMatte; return { width: main ? main.W : 0, height: main ? main.H : 0, maxTexture, renderer, lost, restores, matte: m ? [m.w, m.h] : null }; },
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
    /** An AI layer's video (a <video>; the page keeps it on the right frame), or null to drop it. */
    setAiSource(id, el) {
      const old = aiTex.get(id); if (old) { if (!lost && old.tex) gl.deleteTexture(old.tex); aiTex.delete(id); }
      if (el) aiTex.set(id, { el, tex: lost ? null : tex2(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)), stamp: -1, ver: 0 });
      lookVer++;
    },
    /** Which AI layers show, where and how: [{id, start, end (frames, end not included), amount 0..1, mask, invert}]. */
    setAiLayers(list) {
      aiList = (Array.isArray(list) ? list : []).filter(a => a && a.id).map(a => ({ id: String(a.id), start: +a.start | 0, end: +a.end | 0,
        amount: Math.max(0, Math.min(1, +a.amount || 0)), mask: a.mask || null, invert: !!a.invert }));
      lookVer++;
    },
    setMatteSource(id, src) {
      const old = mattes.get(id); if (old) { if (!lost && old.tex) gl.deleteTexture(old.tex); mattes.delete(id); }
      if (src) { const m = { el: src, tex: null, stamp: -1, ver: 0 }; if (!lost) makeMatteTex(m); mattes.set(id, m); }
      lookVer++;
    },
    // A part's mask for the frame about to be drawn or saved: {width, height, format: "u8", data (top row first), box?}.
    // "depth": the part is chosen by distance (it uses setDepthFrame's distances). null: the part has no mask (no effect).
    // Kept, so the texture can be made again after a graphics-card reset.
    // "depth" with {near}: a "Behind this" layer, near = how far the part it is behind sits on this frame (0 near .. 1 far).
    setMatteFrame(id, f, extra) {
      const old = mattes.get(id);
      if (f === "depth") {
        const near = extra && Number.isFinite(extra.near) ? extra.near : undefined;
        if (old && old.depth && old.near === near) return;
        if (old && old.tex && !lost) gl.deleteTexture(old.tex);
        mattes.set(id, { depth: true, tex: null, near, ver: (old && old.ver || 0) + 1 }); lookVer++; return;
      }
      if (!okFrame(f)) { if (old) { if (!lost && old.tex) gl.deleteTexture(old.tex); mattes.delete(id); lookVer++; } return; }
      if (old && old.frame === f) return;
      const keepTex = old && old.frame && old.tex && old.frame.width === f.width && old.frame.height === f.height ? old.tex : null;
      if (old && old.tex && !keepTex && !lost) gl.deleteTexture(old.tex);
      const m = { frame: f, tex: keepTex, ver: (old && old.ver || 0) + 1 };
      if (!lost) m.tex = frameTex(f, keepTex);
      mattes.set(id, m);
    },
    /** This frame's distances (0 near .. 1 far): {width, height, format: "f16" | "u8", data}, or null for none. */
    setDepthFrame(f) {
      if (!okFrame(f)) { if (depthM) { if (!lost && depthM.tex) gl.deleteTexture(depthM.tex); depthM = null; lookVer++; } return; }
      if (depthM && depthM.frame === f) return;
      const keep = depthM && depthM.tex && depthM.frame.width === f.width && depthM.frame.height === f.height && depthM.frame.format === f.format ? depthM.tex : null;
      if (depthM && depthM.tex && !keep && !lost) gl.deleteTexture(depthM.tex);
      depthM = { frame: f, tex: lost ? null : frameTex(f, keep), ver: (depthM ? depthM.ver : 0) + 1 };
    },
    get hasDepth() { return !!(depthM && depthM.tex); },
    /** The other looks of this video, by id, for parts that use one of them inside. */
    setPartLooks(map) { partLooks = map && typeof map === "object" ? map : {}; lookVer++; },
    /** The shots of the clip ([{start, end}], end exclusive): a focus pull runs over the shot a frame belongs to. */
    setShots(list) { shots = (Array.isArray(list) ? list : []).filter(x => x && Number.isFinite(+x.start) && Number.isFinite(+x.end) && +x.end > +x.start).map(x => ({ start: +x.start | 0, end: +x.end | 0 })); lookVer++; },
    setView(v = {}) {
      const n = Object.assign({}, view);
      if (["wipe", "side", "after", "before"].includes(v.mode)) n.mode = v.mode;
      if (Number.isFinite(+v.split) && v.split !== null) n.split = Math.max(0, Math.min(1, +v.split));
      if (v.zoom === "fit") n.zoom = "fit"; else if (Number.isFinite(+v.zoom) && +v.zoom > 0 && v.zoom !== null) n.zoom = Math.max(0.05, Math.min(32, +v.zoom));
      if (Number.isFinite(+v.cx) && v.cx !== null) n.cx = Math.max(0, Math.min(1, +v.cx));
      if (Number.isFinite(+v.cy) && v.cy !== null) n.cy = Math.max(0, Math.min(1, +v.cy));
      if (Number.isInteger(v.matte)) n.matte = v.matte;
      if (["picture", "depth", "selection"].includes(v.show)) n.show = v.show;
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
    /** Show a picture (ImageBitmap / image / canvas) as the after side of the big viewer, so it can be wiped against the
     *  original at full size (the AI tab's preview). null goes back to the graded picture. */
    pin(img) {
      if (lost) return;
      if (pinTex) { gl.deleteTexture(pinTex); pinTex = null; }
      // an ImageBitmap ignores WebGL's flip setting (it came in upside down): drawn on a canvas first, it is flipped like the clip
      if (img) {
        const w = img.width | 0, hh = img.height | 0, c = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, hh) : Object.assign(document.createElement("canvas"), { width: w, height: hh });
        c.getContext("2d").drawImage(img, 0, 0);
        pinTex = tex2(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); upload(pinTex, c, true);
      }
      draw();
    },
    get pinned() { return !!pinTex; },
    render(opts = {}) {
      lastOpts = opts || {};
      if (disposed || lost) return;
      try {
        if (!srcEl || !main) { draw(); return; }
        refreshSource(); refreshMattes(); refreshAi();
        const seed = seedOf(opts), frame = opts.still ? null : Number.isFinite(opts.frame) ? opts.frame : null;
        const wantMatte = view.matte >= 0;
        const key = [lookVer, seed, frame, srcVer, wantMatte, aiKey(), [...mattes.values()].map(m => m.ver).join(","), depthM ? depthM.ver : 0].join("|");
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
      refreshSource(); refreshAi();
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
      upload(exp.tex, src, false); refreshAi();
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
        for (const m of mattes.values()) if (m.tex) gl.deleteTexture(m.tex);
        if (depthM && depthM.tex) gl.deleteTexture(depthM.tex);
        if (inTex) gl.deleteTexture(inTex);
        for (const k of ["expo", "n2p", "proj", "neg", "zero", "zero3", "black"]) gl.deleteTexture(T[k]);
        for (const k in D.stocks) { gl.deleteTexture(D.stocks[k].tMV); gl.deleteTexture(D.stocks[k].tPC); }
        for (const id in D.prints || {}) { const pr = D.prints[id]; gl.deleteTexture(pr.tN2P); gl.deleteTexture(pr.tPJ); for (const k in pr.stocks) gl.deleteTexture(pr.stocks[k].tPC); }
        for (const k in P) gl.deleteProgram(P[k].p);
        gl.deleteBuffer(vb); gl.deleteVertexArray(vao);
      }
      main = thumbRig = null; luts.clear(); mattes.clear(); inTex = null; disposed = true; srcEl = null;
    },
  };
  draw();
  return engine;
}
