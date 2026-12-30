----------------------------- MODULE Brief ------------------------------
EXTENDS Naturals
CONSTANT Bug
VARIABLES last, cursor, phase, changed, plan, outcome, used, wasted
vars == <<last, cursor, phase, changed, plan, outcome, used, wasted>>

\* Считаем только сообщения, видимые в окне. Граница может попасть внутрь хода.
Init == /\ last = 0 /\ cursor = 0 /\ phase = "idle"
        /\ changed = FALSE /\ plan = FALSE /\ outcome = "open"
        /\ used = FALSE /\ wasted = FALSE
Step == /\ last < 3 /\ last' = last + 1
        /\ UNCHANGED <<cursor, phase, changed, plan, used, wasted, outcome>>
Start == /\ phase = "idle" /\ last > cursor
         /\ cursor' = last /\ phase' = "waiting" /\ changed' = FALSE /\ plan' = FALSE
         /\ UNCHANGED <<last, outcome, used, wasted>>
Finish == /\ phase = "waiting" /\ phase' \in {"ready","failed"}
          /\ UNCHANGED <<last, cursor, changed, plan, used, wasted, outcome>>
\* Смена договора, модели, ветки, пауза, ввод или неподдерживаемая правка.
Revoke == /\ changed' = TRUE
          /\ UNCHANGED <<last, cursor, phase, plan, outcome, used, wasted>>
\* Смена плана не удаляет уже проверенную часть истории.
Replan == /\ plan' = TRUE
          /\ UNCHANGED <<last, cursor, phase, changed, outcome, used, wasted>>
\* keep = last + 1 означает, что весь видимый префикс надо заменить.
Cut(keep) ==
   LET prepared == phase = "ready"
       eligible == prepared /\ ~changed /\ cursor + 1 >= keep
       take == prepared /\ (~changed \/ Bug = "ignoreChange")
                /\ (~plan \/ Bug # "planDropsBrief")
                /\ (cursor + 1 >= keep \/ Bug = "skipGap")
   IN /\ outcome' = IF phase = "waiting" /\ Bug = "waitAtCut" THEN "waiting"
                    ELSE IF take THEN "brief" ELSE "standard"
      /\ used' = (take /\ ~eligible)
      /\ wasted' = (eligible /\ outcome' # "brief")
      /\ UNCHANGED <<last, cursor, phase, changed, plan>>
\* Две единицы работы — порог обновления. Проверка не знает будущего keep.
Due == changed \/ last - cursor >= 2
Request == (Due /\ Bug # "freeze") \/ Bug = "everyTurn"
Refresh == /\ phase = "ready" /\ last > cursor /\ Request
           /\ cursor' = last /\ changed' = FALSE
           /\ UNCHANGED <<last, phase, plan, outcome, used, wasted>>
P34_Refresh == (phase = "ready" /\ last > cursor) => (Request <=> Due)
Next == /\ outcome = "open"
        /\ (Step \/ Start \/ Refresh \/ Finish \/ Revoke \/ Replan
            \/ \E k \in 1..(last+1) : Cut(k))
Spec == Init /\ [][Next]_vars
P30_NoWait == outcome # "waiting"
P31_OnlyCovered == ~used
P33_UseReady == ~wasted
=========================================================================
