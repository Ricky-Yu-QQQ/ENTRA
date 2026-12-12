float travel(float time) { return .27*time+.30*time*time; }
float span() { return .5*length(size)-1.5*radius; }
float direction(float s) {
  float diagonal = atan(size.y,size.x);
  float range = mix(.53,.28,smoothstep(.75,1.65,size.y/size.x));
  float bend = (.48+.52*smoothstep(0.,.78,t))*exp(-pow(max(s,0.)/range,2.));
  return mix(diagonal,tilt,bend);
}
float spread(float s) {
  return min(size.x,size.y)*(.036+.107*smoothstep(-.075,.65,s));
}
