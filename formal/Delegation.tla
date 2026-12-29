---------------------------- MODULE Delegation ----------------------------
EXTENDS Sequences, Naturals
(* Второе сообщение приходит от Capri. Первое может быть обычным вводом
   с тем же текстом. Сопоставление по позиции сохраняет его собственные права. *)
CONSTANT Bug
VARIABLES phase, capri, valid, pending, bad
vars == <<phase, capri, valid, pending, bad>>
Init == /\ phase = "send" /\ capri \in BOOLEAN /\ valid = TRUE /\ pending = <<>> /\ bad = FALSE
Next ==
  \/ /\ phase = "send" /\ phase' = "returned"
     /\ UNCHANGED <<capri, valid, pending, bad>>
  \/ /\ phase \in {"send","returned"} /\ phase' = "queued"
     /\ pending' = IF valid /\ (phase = "send" \/ Bug # "cancelEarly")
                   THEN <<capri \/ Bug = "trustAny">> ELSE <<>>
     /\ UNCHANGED <<capri, valid, bad>>
  \/ /\ phase = "queued" /\ valid /\ phase' = "burst"
     /\ pending' = IF Bug = "overwrite" THEN <<TRUE>>
                   ELSE IF ~capri /\ Bug = "dropMixed" THEN pending ELSE Append(pending, TRUE)
     /\ UNCHANGED <<capri, valid, bad>>
  \/ /\ phase = "queued" /\ valid /\ phase' = "burst"
     (* Первый ввод уже принят для запуска, но очередь Pi пока пуста. *)
     /\ pending' = IF Bug = "clearOnEmpty" THEN <<TRUE>> ELSE Append(pending, TRUE)
     /\ UNCHANGED <<capri, valid, bad>>
  \/ /\ valid /\ valid' = FALSE /\ pending' = IF Bug = "retain" THEN pending ELSE <<>>
     /\ UNCHANGED <<phase, capri, bad>>
  \/ /\ phase \in {"queued","burst","second"}
     /\ phase' = IF phase = "burst" THEN "second" ELSE "done"
     /\ LET allowed == IF pending = <<>> THEN FALSE ELSE Head(pending)
        IN bad' = (bad \/ (allowed # (valid /\ (phase = "second" \/ capri))))
     /\ pending' = IF pending = <<>> THEN <<>> ELSE Tail(pending)
     /\ UNCHANGED <<capri, valid>>
Spec == Init /\ [][Next]_vars
Delivery == ~bad
=============================================================================
