#import "lib.typ": *

= Flyover Notices

When a plane passes right over your home, a box pops open in the middle of the radar. This needs a relay connected to a
flyover feed, a service that announces planes overhead (see _The Relay_).

#align(center, shot("notice", width: 75%, callouts: ((1, 180, 97), (2, 204, 108), (3, 180, 120), (4, 112, 132))))
#v(1mm)
#key(1)[Headline][*OVERHEAD!*, *LOOK UP!*... and the callsign. *MAYDAY!*: an emergency.]
#key(2)[Airline][and the aircraft type.]
#key(3)[Route][altitude and ground speed, when known.]
#key(4)[Buttons][*C* opens the aircraft's details. *B* dismisses the notice; it goes by itself after
  15 seconds.]

A chime plays as it arrives (*SOUND* in Setup turns it off); some home airports have their own. In the
Cockpit View the notice scrolls along the bottom. The relay can pass on other news too, each with its own icon
and chime: the doorbell (a bell, green), information (*i*, white, quiet) or an alarm (*!*, all red).

When any aircraft on the radar squawks an emergency (7700, 7600 radio failure or 7500), the same box
opens with *SQUAWK 7700 EMERGENCY*, where it is, and a two-tone alert.
