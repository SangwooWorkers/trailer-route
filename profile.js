// 트레일러용 BRouter 경로 프로필을 만든다.
// roadScale: 차도 회피 강도 (1 = 보통, 1.6 = 조심, 2.5 = 매우 조심)
// signalCost: 신호등 하나를 몇 m 돌아가는 것과 같게 볼지 (기본 250)
// bikeFirst: 자전거도로가 아닌 길에 더하는 비용 (0 = 보통, 0.4 = 우선, 0.9 = 강하게)
function buildTrailerProfile(roadScale, signalCost, bikeFirst) {
  const s = roadScale;
  const sig = Math.round(signalCost == null ? 250 : signalCost);
  const bf = Number(bikeFirst) || 0;
  const q = (base) => (base + bf).toFixed(2);
  const n = (base) => (1 + base * s).toFixed(2);
  const p = (base) => (base * s).toFixed(2);

  return `# family bike trailer profile (generated)
---context:global

assign validForBikes = true
assign processUnusedTags = true

assign downhillcost = 60
assign downhillcutoff = 1.5
assign uphillcost = 80
assign uphillcutoff = 1.5

assign totalMass = 140
assign maxSpeed = 25
assign S_C_x = 0.4
assign C_r = 0.012
assign bikerPower = 110

assign turnInstructionMode = 0
assign considerTurnRestrictions = true

---context:way

assign any_cycleroute =
  or route_bicycle_icn=yes or route_bicycle_ncn=yes or route_bicycle_rcn=yes route_bicycle_lcn=yes

assign nodeaccessgranted = or any_cycleroute lcn=yes

assign hascycleway =
  or cycleway=lane|track or cycleway:left=lane|track or cycleway:right=lane|track cycleway:both=lane|track

assign bikedesignated = or bicycle=designated or bicycle_road=yes cyclestreet=yes
assign bikeallowed = or bikedesignated bicycle=yes|permissive

assign ispaved = or surface=paved|asphalt|concrete|paving_stones|sett|wood|metal smoothness=excellent|good
assign isunpaved = not or ispaved or ( and surface= smoothness= ) surface=compacted|fine_gravel
assign isrough = or smoothness=bad|very_bad|horrible|very_horrible|impassable surface=cobblestone|sand|mud|grass|pebblestone

assign turncost = if junction=roundabout then 0 else 60

assign initialclassifier = if route=ferry then 2 else 1
assign initialcost = if route=ferry then 10000 else 0

assign defaultaccess =
  if access= then not motorroad=yes
  else if access=private|no then false
  else true

assign bikeaccess =
  if bicycle= then
  (
    if bicycle_road=yes then true
    else if vehicle= then ( if highway=footway then false else defaultaccess )
    else not vehicle=private|no
  )
  else not bicycle=private|no|dismount|use_sidepath

assign footaccess =
  if bicycle=dismount then true
  else if foot= then defaultaccess
  else not foot=private|no|use_sidepath

assign accesspenalty =
  if bikeaccess then 0
  else if footaccess then 2
  else if bicycle=use_sidepath then 25
  else 10000

assign badoneway =
  if reversedirection=yes then
    if oneway:bicycle=yes then true
    else if oneway= then junction=roundabout
    else oneway=yes|true|1
  else oneway=-1

assign onewaypenalty =
  if badoneway then
  (
    if ( or cycleway=opposite|opposite_lane|opposite_track oneway:bicycle=no ) then 0
    else if ( highway=primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|trunk|trunk_link ) then 60
    else 6
  )
  else 0

# faster and wider roads are worse with a trailer
assign speedpenalty =
  if maxspeed=70|80|90|100|110|120|130 then ${p(4)}
  else if maxspeed=60 then ${p(1.5)}
  else if maxspeed=50 then ${p(0.4)}
  else 0

assign lanespenalty =
  if lanes=4|5|6|7|8 then ${p(1.5)}
  else if lanes=3 then ${p(0.5)}
  else 0

assign roadextra = if hascycleway then 0 else add speedpenalty lanespenalty

assign costfactor

  if ( and highway= not route=ferry ) then 10000
  else if ( highway=motorway|motorway_link ) then 10000
  else if ( highway=proposed|abandoned|construction ) then 10000
  else if ( highway=steps ) then 10000
  else if ( route=ferry ) then 10000

  else min 9999

  add max onewaypenalty accesspenalty
  add ( if isrough then 3 else if isunpaved then 1.2 else 0 )

  if      ( highway=cycleway ) then 1.0
  else if ( highway=pedestrian ) then ( if bikeallowed then 1.5 else 2.5 )
  else if ( highway=living_street ) then ${q(1.05)}
  else if ( highway=path|footway|track|bridleway ) then
  (
    if bikedesignated then 1.0
    else if bikeallowed then ${q(1.3)}
    else if highway=track then ( if tracktype=grade1 then 1.3 else 2.5 )
    else ${q(1.6)}
  )

  else add roadextra

       if ( highway=residential ) then ${q(1.15)}
  else if ( highway=service ) then ${q(1.35)}
  else if ( highway=unclassified|road ) then ${n(0.4)}
  else if ( highway=tertiary|tertiary_link ) then ( if hascycleway then 1.3 else ${n(1.5)} )
  else if ( highway=secondary|secondary_link ) then ( if hascycleway then 1.8 else ${n(4)} )
  else if ( highway=primary|primary_link ) then ( if hascycleway then 2.5 else ${n(8)} )
  else if ( highway=trunk|trunk_link ) then ( if hascycleway then 5 else ${n(20)} )
  else 3

---context:node

assign defaultaccess =
  if ( access= ) then true
  else if ( access=private|no ) then false
  else true

assign bikeaccess =
  if nodeaccessgranted=yes then true
  else if bicycle= then
  (
    if vehicle= then defaultaccess
    else not vehicle=private|no
  )
  else not bicycle=private|no|dismount

assign footaccess =
  if bicycle=dismount then true
  else if foot= then defaultaccess
  else not foot=private|no

# barriers a trailer cannot pass, or can only pass with trouble
assign barriercost =
  if barrier=stile|kissing_gate|turnstile|horse_stile then 1000000
  else if barrier=cycle_barrier|chicane|motorcycle_barrier|log|debris|fallen_tree|kerb then 3000
  else if barrier=block|chain then 400
  else if barrier=bollard then 100
  else 0

assign initialcost =
  add barriercost
  add ( if kerb=raised then 300 else 0 )
  (
    if or highway=traffic_signals and highway=crossing crossing=traffic_signals then ${sig}
    else if bikeaccess then 0
    else ( if footaccess then 100 else 1000000 )
  )
`;
}

if (typeof module !== 'undefined') module.exports = { buildTrailerProfile };
