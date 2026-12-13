Voiding a patient leaves their active queue entries untouched, so they keep showing up in the service queues UI as rows with a blank name.

Steps to reproduce (dev3)

1. Register a patient, start a visit, add them to a queue.
2. Void the patient via DELETE /ws/rest/v1/patient/{uuid}?reason=...
3. Load the service queues page or GET /ws/rest/v1/queue-entry?isEnded=false.

The queue entry is still returned, unended and unvoided. The patient on it has voided: true and an empty display, so the UI renders a row with no name.

What's going on

* The REST patient delete voids the patient's visits first (via visitService.voidVisit(visit, "Patient deleted")) and then voids the patient. We can confirm the visits on dev3 are voided with that reason.
* The queue module's VisitWithQueueEntriesSaveHandler is supposed to void queue entries when the visit voids, but it doesn't fire on the voidVisit() path. That's the same root cause as an earlier reported bug, and a pull request in the queue module addresses it with a MethodBeforeAdvice on VisitService.
* Even with that fix, nothing handles the patient void itself. Core's PatientDataVoidHandler only voids encounters, and PatientService.voidPatient() called directly (not via REST) doesn't touch visits at all, so queue entries for the patient stay active. Entries without a visit also wouldn't be covered.
* QueueEntryDaoImpl only filters on the queue entry's own voided flag, not the patient's, so stale entries come back from every search.

Proposed fix

* Add a VoidHandler<Patient> (or equivalent advice on PatientService.voidPatient) in the queue module that voids the patient's active queue entries with the same void reason, and unvoids them on unvoidPatient.
* As a safety net, exclude entries whose patient is voided from QueueEntryDaoImpl searches unless includeVoided is set.

Why does the visit-void handling not already clean up queue entries, and what was decided or tried earlier about queue entries when a visit is voided, and what is still open?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
