#version 300 es
precision highp float;
uniform vec2 size;
uniform float t, radius, lift, tilt, settle;
uniform sampler2D randomField;
out vec3 light;
out float side;

#include "current.glsl"
// The loose stars first follow the clouds, then join the inclined orbit.
vec2 flight(float s, vec4 seed, vec4 detail, float side) {
  float a = direction(s);
  float h = seed.y+seed.z+detail.z-1.5;
  float scatter = h*(.75+detail.y*2.)*spread(s);
  float radial = 1.5*radius + span()*max(s,0.);
  vec2 arm = vec2(radial,scatter);
  float phase = min(s,0.)*(5.+2.*detail.x);
  vec2 disc = radius*vec2((1.5+.34*h)*cos(phase),.32*sin(phase));
  vec2 point = mix(disc,arm,smoothstep(-.078,.084,s));
  return side*mat2(cos(a),sin(a),-sin(a),cos(a))*point;
}
void main() {
  ivec2 id = ivec2(gl_InstanceID % 256,gl_InstanceID/256);
  vec4 seed = texelFetch(randomField,id,0);
  vec4 detail = texelFetch(randomField,id+ivec2(0,96),0);
  float tail = float(gl_VertexID/2)/4.;
  side = (gl_VertexID&1)==0 ? -1. : 1.;
  float signX = (gl_InstanceID&1)==0 ? -1. : 1.;
  float u = .023+1.23*(seed.x+detail.x/256.);
  float speed = .87+seed.w*.26;
  float bright = pow(detail.w,6.);
  float dt = tail*(.003+.015*bright);
  float s = u-travel(t-dt)*speed;
  vec2 p = flight(s,seed,detail,signX);
  vec2 tangent = flight(s+.001,seed,detail,signX)-p;
  vec2 normal = vec2(-tangent.y,tangent.x)/max(.00001,length(tangent));
  float weight = (1.45+1.7*bright)*max(.63,min(size.x,size.y)/1040.);
  vec2 screen = p + normal*side*weight*(1.-.48*tail);
  gl_Position = vec4(2.*(screen+vec2(0.,lift))/size,0.,1.);
  vec3 hue = signX<0. ? vec3(.21,.58,1.) : vec3(1.,.47,.15);
  float fade = smoothstep(-.32,-.04,s)*(1.-smoothstep(.9,1.26,u));
  fade *= smoothstep(.98,1.19,length(p)/radius)*(1.-settle);
  light = mix(hue,vec3(1.),.5*detail.w)*(.28+.56*bright)*fade*pow(1.-tail,1.55);
}
