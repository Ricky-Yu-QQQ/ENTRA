#version 300 es
precision highp float;
uniform vec2 size;
uniform float t, radius, lift, tilt, settle;
uniform float squash, tile, roll;
uniform sampler2D randomField;
#include "current.glsl"
out vec4 pixel;
const vec3 ice = vec3(.056,.453,1.);
const vec3 fire = vec3(1.,.308,.048);
const vec3 black = vec3(.006,.007,.011);
const float tau = 6.2831853;
float sq(float x) { return x*x; }
float bell(float x) { return exp(-x*x); }
float noise2(vec2 p) { return textureLod(randomField,p/256.,0.).r; }
mat2 turn(float a) { return mat2(cos(a),sin(a),-sin(a),cos(a)); }
vec3 temperature(float x) { return mix(ice,fire,smoothstep(-.78,.78,x)); }

// Each layer keeps its own star positions and phases as the view moves.
vec3 stars(vec2 p, float n, float width) {
  vec2 grid = p*n;
  vec4 rand = textureLod(randomField,(floor(grid)+.5)/256.,0.);
  vec2 q = (fract(grid)-.11-.78*rand.xy)/n;
  float bright = pow(rand.z,5.);
  float pixels = min(size.x,size.y);
  float d = length(q)*pixels;
  float sigma = max(.51,width*(.48+.72*bright)*pixels/940.);
  float twinkle = .86+.22*sin(t*(2.+rand.y*3.)+tau*rand.x);
  float glow = bell(d/sigma)+.11*bright*bell(d/(sigma*3.1));
  vec3 tint = mix(vec3(.45,.7,1.),vec3(1.,.78,.55),rand.w);
  return tint*twinkle*glow*(.22+bright);
}

vec3 beacons(vec2 p) {
  vec2 cell = p*5.6;
  vec4 rand = textureLod(randomField,(floor(cell)+.5)/256.,0.);
  vec2 v = (fract(cell)-.19-.62*rand.xy)*178.;
  v *= mix(.68,1.,smoothstep(360.,860.,min(size.x,size.y)));
  float pulse = .72+.28*sin(t*(3.+rand.x)+rand.y*tau);
  v /= (.66+.56*rand.w)*(.6+.45*pulse);
  float d = length(v);
  float crossLight = bell(v.x/.68)*bell(v.y/11.)+bell(v.y/.72)*bell(v.x/8.);
  vec3 hue = mix(vec3(.29,.57,1.),vec3(1.,.58,.27),rand.w);
  return smoothstep(.61,.96,rand.z)*pulse*(hue*(.56*bell(d/5.)+.12*bell(d/14.))
       + mix(hue,vec3(1.),.69)*(2.85*bell(d/1.57)+.76*crossLight));
}

// Long luminous clouds, broken up by narrow lanes of dust.
float clouds(vec2 p) {
  float sum = 0.;
  float weight = .46;
  for (int i=0;i<6;i++) {
    sum += weight*noise2(p);
    p = mat2(1.74,1.19,-1.19,1.74)*p + 32.;
    weight *= .57;
  }
  return sum;
}

// Measure distance along the two arms, then advect both dust and stars inward.
vec3 currents(vec2 point) {
  float s = (length(point)-1.5*radius)/span();
  float u = s+travel(t);
  if (s<-.12 || u>1.29) return vec3(0.);
  vec2 local = turn(-direction(s))*point;
  float side = sign(local.x);
  float across = local.y/spread(s);
  float edge = smoothstep(-.11,.06,s)*(1.-smoothstep(.92,1.26,u));
  vec2 v = vec2(u*side*7.,across);
  float warp = clouds(v*.82+11.)-.51;
  float clusters = clouds(v*vec2(1.25,2.34)+32.);
  float dust = clouds(v*vec2(2.4,3.1)+79.);
  float y = across+warp*1.67;
  float lane = y+.83*(dust-.53);
  float veil = 1.-.83*bell(lane/.245)*smoothstep(.31,.63,dust);
  float density = veil*(.26*bell(y/1.6)+1.68*bell(y/.87))*pow(clusters,2.5);
  float wave = .47+1.35*bell((u-.67)/.34);
  vec3 hue = side<0. ? vec3(.08,.41,1.) : vec3(1.,.31,.056);
  vec3 light = hue*(density*.98+.075*bell(y/1.34));
  light += mix(hue,vec3(1.),.68)*density*density*.65;
  return light*wave*edge;
}

vec3 space(vec2 uv, vec2 p) {
  float r = max(.96,length(p));
  vec2 q = turn(.12/(r*r)-.007*t)*uv*(1.-.31/(r*r))*(1.+.01*t);
  vec3 sky = beacons(uv*(1.+.009*t)+vec2(.51,.57))*smoothstep(1.18,1.6,r);
  sky += stars(q,20.,1.72) + .91*stars(turn(.72)*q+7.7,39.,1.2);
  sky += .71*stars(q-4.5,73.,.88)+.39*stars(turn(-.41)*q+3.6,108.,.62);
  return sky;
}

// Differential rotation carries fine threads faster at the inner edge of the disc.
float streams(float r, float phi, float speed) {
  float v = phi/tau - speed*inversesqrt(r*r*r);
  vec2 p = vec2(v,r);
  float roll = noise2(p*vec2(12.,4.))-.5;
  p.y += .058*roll+.011*(noise2(p*vec2(38.,17.))-.5);
  float a = noise2(p*vec2(16.,10.));
  float b = noise2(p*vec2(34.,47.));
  float c = noise2(p*vec2(68.,94.));
  return .17+3.9*sq(.47*a+.33*b+.2*c);
}

vec3 disc(vec2 p, float d, float phase, float aperture, float energy) {
  // The far side bends up around the shadow. The near side crosses in front.
  float farSide = smoothstep(-.13,.12,p.y);
  float bend = 1.-farSide*(1.-settle)/sq(sq(max(d,1.001)));
  vec2 plane = vec2(p.x,p.y/aperture)*bend;
  float r = max(.01,length(plane));
  float phi = atan(plane.y,plane.x);
  float u = (r-mix(1.48,1.69,settle))*(1.+settle*3.4);
  float visible = mix(1.,smoothstep(1.,1.018,d),farSide)*smoothstep(.63,1.22,r);
  float flow = streams(max(1.,r),phi,phase);
  float hot = (.26*bell((u-.5)/1.18)+.54*bell((u-.16)/.45)+
             .61*bell(u/.21)+.75*bell((u+.09)/.048))*flow;
  hot += 1.48*bell((u+.17)/.019) + .43*bell((u-.21)/.029);
  hot += .12*bell(u/2.1)*flow;
  float az = sin(2.*phi+phase*6.-r*1.2);
  hot *= .85+.22*az;
  vec3 hue = temperature(p.x+.22*sin(phase*5.+phi));
  vec3 light = mix(hue*hue,hue,.47)*hot + hue*(.24*bell((u-.03)/.51));
  light += vec3(.73,.84,1.)*(.51*bell((u+.17)/.035)+.073*sq(hot));
  return light*visible*energy;
}

vec3 horizon(vec2 p, float d, float phase) {
  float x = d-1.;
  float a = atan(p.y,p.x);
  float shimmer = noise2(vec2(a*11.+phase*8.,d*70.));
  float caustic = .42+.44*sq(cos(a-.33))+.32*sq(sin(a*3.+phase*4.));
  vec3 hue = temperature(p.x-.15);
  float light = 2.1*bell(x/.011)+.48*bell(x/.036)+.14*bell(x/.11);
  light += smoothstep(.003,.038,x)*exp(-max(0.,x)*6.5)*(.22+.4*shimmer);
  light += .62*bell((x-.043)/.007)+.17*bell((x-.091)/.013);
  return caustic * (hue*light + vec3(.58,.68,.86)*bell(x/.006));
}

// Grow each capsule from its lower end, then soften the landing with a blink.
float eye(vec2 q, float delay, float aa) {
  float time = t-delay;
  float dotSize = smoothstep(1.88,2.035,time);
  float grow = smoothstep(2.005,2.19,time)+.23*bell((time-2.17)/.056);
  float blink = smoothstep(2.695,2.79,t)*(1.-smoothstep(2.79,2.918,t));
  float width = .124*dotSize;
  float h = 1.-.79*blink;
  q.y = (q.y+.12*(1.-grow))/h;
  q.y -= clamp(q.y,-.12*grow,.12*grow);
  return dotSize*(1.-smoothstep(-aa,aa,h*(length(q)-width)));
}

vec3 brand(vec2 p, float d, float aa) {
  vec3 base = vec3(11.,11.,12.)/255.;
  // The two ends of the orbit tuck behind the icon's rounded corners in flight.
  vec2 face = turn(tilt-roll)*p;
  vec2 corner = abs(face)-(mix(1.89,1.24,tile)-.53);
  float box = length(max(corner,0.))+min(max(corner.x,corner.y),0.)-.53;
  float inside = 1.-smoothstep(-aa,aa,box);
  float bounce = bell((t-2.805)/.11);
  vec3 tint = temperature(face.x);
  vec3 enamel = vec3(.082,.082,.087)+.027*face.y;
  enamel += tint*(.035+.065*bounce)*bell((box+.02)/.27);
  vec3 rim = vec3(.115)+tint*(.078+.24*bounce);
  base += tile*tint*(.033+.045*bounce)*bell(box/.41);
  base = mix(base,enamel,inside*tile);
  base += tile*rim*(1.-smoothstep(.005,.005+aa,abs(box)));
  vec3 hue = mix(vec3(.11,.55,1.),vec3(1.,.43,.105),smoothstep(-1.08,1.08,p.x));
  hue += vec3(.105,.11,.09)*bell(p.x/.76);
  vec2 orbit = p/vec2(1.69,.352);
  float ring = (length(orbit)-1.) * max(length(orbit),.01) / max(.01,length(orbit/vec2(1.69,.352)));
  float width = mix(.071,.043,smoothstep(-.18,.18,p.y));
  float band = 1.-smoothstep(width-aa,width+aa,abs(ring));
  float edge = 1.-smoothstep(.024-aa,.024+aa,abs(d-1.));
  vec3 color = mix(base,vec3(.0),1.-smoothstep(.97,1.,d));
  vec2 gaze = vec2(.31,.17)+vec2(-.13,-.025)*(1.-smoothstep(2.09,2.4,t));
  gaze.y += .076*bell((t-2.53)/.15)-.048*bell((t-2.83)/.1);
  vec2 q = turn(-.095)*(p-gaze);
  float eyes = max(eye(q+vec2(.231,0.),0.,aa),eye(q-vec2(.231,0.),.046,aa));
  color = mix(color,vec3(1.),eyes);
  band *= max(step(p.y,0.),step(1.,d))*inside;
  color = mix(color,hue,edge);
  vec3 orbitColor = mix(vec3(.19,.39,1.),vec3(.1,.68,.99),smoothstep(-1.6,-.25,p.x));
  orbitColor = mix(orbitColor,vec3(1.,.46,.132),smoothstep(-.46,.66,p.x));
  return mix(color,orbitColor,band);
}

void main() {
  vec2 uv = (gl_FragCoord.xy-.5*size-vec2(0.,lift))/min(size.x,size.y);
  vec2 body = uv*min(size.x,size.y)/radius;
  vec2 p = turn(-tilt)*(body*vec2(1./squash,squash));
  float d = length(p);
  float aa = .79/radius;
  vec3 logo = brand(p,d,aa);
  vec2 skyUV = (gl_FragCoord.xy-.5*size)/min(size.x,size.y);
  vec3 starscape = space(skyUV,mix(p,skyUV*12.,settle));
  logo += .31*starscape*smoothstep(1.78,3.45,length(body));
  if (settle>=1.) { pixel=vec4(logo,1.); return; }

  float ignite = smoothstep(.27,.86,t);
  float burst = bell((t-.64)/.17)+.64*bell((t-1.53)/.14);
  float phase = t*.75+.94*smoothstep(1.23,1.88,t);
  float angle = .045+.161*smoothstep(.03,1.38,t);
  vec3 bg = vec3(.009,.014,.028)+starscape*1.10;
  bg += currents(uv*min(size.x,size.y));
  vec3 col = mix(bg,black,1.-smoothstep(.98,1.,d));
  col += horizon(p,d,phase)*(.22+ignite*1.02+.36*burst);
  vec2 dx = dFdx(p)*.27;
  vec2 dy = dFdy(p)*.27;
  // Supersample only the region where the narrow filaments are visible.
  if (abs(p.y)<1.8 && abs(p.x)<6.) {
    vec3 gas = vec3(0.);
    for (int i=0; i<4; ++i) {
      vec2 samplePos = p+((i&1)==0?dx:-dx)+((i&2)==0?dy:-dy);
      gas += disc(samplePos,length(samplePos),phase,angle,ignite*(1.+burst*.43));
    }
    col += gas*.25;
  }
  col += temperature(p.x)*(.19+.17*burst)*bell((d-1.05)/.64)*smoothstep(.88,1.1,d);
  col *= 1.-.19*smoothstep(.39,.99,length(uv));
  vec3 film = 1.-exp(-col);
  film += (noise2(gl_FragCoord.xy)-.5)*.012;
  pixel = vec4(mix(film,logo,settle),1.);
}
