---------------------------- MODULE Delegation ----------------------------
(* Одна отправка. Выход из send не означает, что Pi уже вызвал input. *)
CONSTANT Bug
VARIABLES phase, approved, valid, permit, bad
vars == <<phase, approved, valid, permit, bad>>
Init == /\ phase = "send" /\ approved \in BOOLEAN /\ valid = TRUE /\ permit = FALSE /\ bad = FALSE
Next ==
  \/ /\ phase = "send" /\ phase' = "returned"
     /\ UNCHANGED <<approved, valid, permit, bad>>
  \/ /\ phase \in {"send","returned"} /\ phase' = "queued"
     /\ permit' = (approved /\ valid /\ (phase = "send" \/ Bug # "cancelEarly"))
     /\ UNCHANGED <<approved, valid, bad>>
  \/ /\ phase = "queued" /\ phase' = "visible"
     /\ bad' = (valid /\ approved /\ ~permit)
     /\ UNCHANGED <<approved, valid, permit>>
  \/ /\ valid /\ valid' = FALSE /\ permit' = (permit /\ Bug = "retain")
     /\ UNCHANGED <<phase, approved, bad>>
  \/ /\ phase = "visible" /\ permit /\ phase' = "used" /\ permit' = FALSE
     /\ bad' = (bad \/ ~valid \/ ~approved)
     /\ UNCHANGED <<approved, valid>>
Spec == Init /\ [][Next]_vars
Delivery == ~bad
=============================================================================
