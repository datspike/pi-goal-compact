---------------------------- MODULE OwnerQueue ----------------------------
EXTENDS Naturals
(* Пока Pi готовит ответ, владелец ставит в очередь уточнение.
   Предыдущий вызов может создать цель или потратить прошлый ответ. *)
CONSTANT Bug
VARIABLES phase, fresh
vars == <<phase, fresh>>
Init == /\ phase = "typing" /\ fresh = FALSE
Next ==
  \/ /\ phase = "typing" /\ phase' = "rejected" /\ fresh' = (Bug = "rejectedRpc")
  \/ /\ phase = "typing" /\ phase' = "queued"
     /\ fresh' = (fresh \/ Bug = "early")
  \/ /\ phase = "queued" /\ phase' = "expanded" /\ fresh' = (Bug = "earlySlash")
  \/ /\ phase = "expanded" /\ phase' = "delivered" /\ fresh' = (Bug # "rawSlash")
  \/ /\ phase = "queued" /\ phase' = "changed" /\ fresh' = FALSE
  \/ /\ phase = "queued" /\ phase' = "older" /\ fresh' = (Bug = "sameText")
  \/ /\ phase \in {"queued", "changed", "older"} /\ phase' = "delivered"
     /\ fresh' = IF Bug = "lost" THEN fresh ELSE TRUE
  \/ /\ phase = "delivered" /\ fresh /\ phase' = "used" /\ fresh' = FALSE
Spec == Init /\ [][Next]_vars
Delivered == (phase \in {"queued", "older", "rejected", "expanded"} => ~fresh) /\ (phase = "delivered" => fresh) /\ (phase = "used" => ~fresh)
=============================================================================
