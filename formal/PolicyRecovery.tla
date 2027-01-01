---------------------------- MODULE PolicyRecovery ----------------------------
(* Отказ защитной проверки провайдера: пауза, сводка другой моделью или
   готовой памятью, возобновление той же цели и продолжение. *)
EXTENDS Naturals
CONSTANT Bound, Bug
VARIABLES route, status, goal, projection, phase, attempts, model, summaryCall,
          saved, failed, resumed, work
vars == <<route, status, goal, projection, phase, attempts, model, summaryCall,
          saved, failed, resumed, work>>

Init ==
    /\ route \in {"twin", "alt", "none"}
    /\ status = "active"
    /\ goal = "g1"
    /\ projection = "ready"
    /\ phase = "working"
    /\ attempts = 0
    /\ model = "astra"
    /\ summaryCall = ""
    /\ saved = FALSE
    /\ failed = FALSE
    /\ resumed = FALSE
    /\ work = 0

(* Провайдер отказал активной цели защитной проверкой: пауза и запуск
   восстановления. Полномочия и активная модель не меняются. *)
Refuse ==
    /\ status = "active" /\ phase = "working" /\ attempts = 0
    /\ status' = "paused" /\ phase' = "refused"
    /\ projection' = "syncing"
    /\ UNCHANGED <<route, goal, attempts, model, summaryCall, saved, failed,
                   resumed, work>>

(* Документ цели и проекция догоняют паузу. *)
ProjectionSync ==
    /\ projection = "syncing" /\ projection' = "ready"
    /\ UNCHANGED <<route, status, goal, phase, attempts, model, summaryCall,
                   saved, failed, resumed, work>>

(* Пока цель на паузе, ветку могли переключить на другую цель. *)
ChangeGoal ==
    /\ goal = "g1" /\ status = "paused" /\ goal' = "g2"
    /\ UNCHANGED <<route, status, projection, phase, attempts, model, summaryCall,
                   saved, failed, resumed, work>>

(* Одна попытка смены окна. Готовая память двойника или отдельная модель
   сводки; активная модель не должна получать повторный запрос. *)
StartAttempt ==
    /\ route # "none"
    /\ (phase = "refused"
        \/ (Bug = "repeatAfterFailure" /\ phase \in {"compacting", "failed", "compacted"}))
    /\ attempts < Bound
    /\ attempts' = attempts + 1
    /\ phase' = "compacting"
    /\ model' = IF Bug = "switchModel" THEN "deepseek" ELSE model
    /\ summaryCall' = IF route = "twin" THEN "twin"
                       ELSE IF Bug = "sameModel" THEN "astra" ELSE "deepseek"
    /\ UNCHANGED <<route, status, goal, projection, saved, failed, resumed, work>>

CompactSaved ==
    /\ phase = "compacting" /\ phase' = "compacted" /\ saved' = TRUE
    /\ UNCHANGED <<route, status, goal, projection, attempts, model, summaryCall,
                   failed, resumed, work>>

CompactFailed ==
    /\ phase = "compacting" /\ phase' = "failed" /\ failed' = TRUE
    /\ UNCHANGED <<route, status, goal, projection, attempts, model, summaryCall,
                   saved, resumed, work>>

(* Автоматическое возобновление только той же цели, после сохранённой сводки
   и синхронизированной проекции. *)
Resume ==
    /\ status = "paused"
    /\ (IF Bug = "resumeBeforeSaved" THEN phase \in {"compacting", "compacted"}
        ELSE IF Bug = "resumeOnFail" THEN phase \in {"compacted", "failed"}
        ELSE phase = "compacted")
    /\ (IF Bug = "resumeChanged" THEN TRUE ELSE goal = "g1")
    /\ (IF Bug = "resumeBeforeProjection" THEN TRUE ELSE projection = "ready")
    /\ status' = "active" /\ phase' = "working" /\ resumed' = TRUE
    /\ UNCHANGED <<route, goal, projection, attempts, model, summaryCall,
                   saved, failed, work>>

(* Скрытое продолжение работы: только у активной цели. *)
Continue ==
    /\ ((resumed /\ status = "active") \/ Bug = "continueWhilePaused")
    /\ work < Bound
    /\ work' = work + 1
    /\ UNCHANGED <<route, status, goal, projection, phase, attempts, model,
                   summaryCall, saved, failed, resumed>>

Next == \/ Refuse \/ ProjectionSync \/ ChangeGoal \/ StartAttempt
        \/ CompactSaved \/ CompactFailed \/ Resume \/ Continue
Spec == Init /\ [][Next]_vars

(* Сводка после отказа не уходит активной модели, которая получила отказ. *)
P35_NoActiveModelSummary == summaryCall # "astra"
(* Восстановление не меняет активную модель. *)
P36_ActiveModelKept == model = "astra"
(* Возобновляется только та же цель, а не подменённая на паузе. *)
P37_SameGoalOnlyResume == status = "active" => goal = "g1"
(* Возобновление ждёт синхронизации документа цели. *)
P38_ResumeAfterProjection == status = "active" => projection = "ready"
(* Неудачная сводка оставляет цель на паузе. *)
P39_FailureStaysPaused == failed => status = "paused"
(* На один отказ приходится не больше одной автоматической попытки. *)
P40_BoundedAttempts == attempts <= 1
(* До возобновления работа не идёт. *)
P41_WorkOnlyActive == work = 0 \/ phase = "working"
(* Успешное возобновление возможно только после сохранённой сводки. *)
P42_OnlyAfterSaved == (resumed /\ ~failed) => saved
=============================================================================
