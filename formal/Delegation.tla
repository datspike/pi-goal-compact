---------------------------- MODULE Delegation ----------------------------
EXTENDS Sequences, Naturals
(* Два сообщения. Возврат send не отменяет полномочие до input.
   Номер в очереди обозначает конкретный текст, а не позицию ветки. *)
CONSTANT Bug
VARIABLES phase, capri, valid, pending, bad
vars == <<phase, capri, valid, pending, bad>>
Init == /\ phase = "send" /\ capri \in BOOLEAN /\ valid = TRUE /\ pending = <<>> /\ bad = FALSE
Next ==
  \/ /\ phase = "send" /\ phase' = "returned"
     /\ UNCHANGED <<capri, valid, pending, bad>>
  \/ /\ phase \in {"send","returned"} /\ phase' = "queued"
     /\ pending' = IF (capri \/ Bug = "trustAny") /\ valid /\ (phase = "send" \/ Bug # "cancelEarly")
                   THEN <<1>> ELSE <<>>
     /\ UNCHANGED <<capri, valid, bad>>
  \/ /\ phase = "queued" /\ capri /\ valid /\ phase' = "burst"
     /\ pending' = IF Bug = "overwrite" THEN <<2>> ELSE Append(pending, 2)
     /\ UNCHANGED <<capri, valid, bad>>
  \/ /\ valid /\ valid' = FALSE /\ pending' = IF Bug = "retain" THEN pending ELSE <<>>
     /\ UNCHANGED <<phase, capri, bad>>
  \/ /\ phase \in {"queued","burst","second"}
     /\ phase' = IF phase = "burst" THEN "second" ELSE "done"
     /\ LET matches == IF pending = <<>> THEN FALSE ELSE Head(pending) = (IF phase = "second" THEN 2 ELSE 1)
        IN bad' = (bad \/ (matches # (valid /\ capri)))
     /\ pending' = IF pending = <<>> THEN <<>> ELSE Tail(pending)
     /\ UNCHANGED <<capri, valid>>
Spec == Init /\ [][Next]_vars
Delivery == ~bad
=============================================================================
