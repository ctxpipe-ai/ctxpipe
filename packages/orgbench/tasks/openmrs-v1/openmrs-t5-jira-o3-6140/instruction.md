After a visit note is edited, the visit summary PDF still lists the diagnoses the edit replaced, so the same diagnosis can show up more than once. The patient chart shows the right list, so the PDF and the screen disagree.

Steps to reproduce (RefApp 3.8.0, Platform 2.8.10, patientdocuments 1.2.0)

1. Start a visit and save a visit note with one diagnosis, e.g. Fatigue.
2. Edit the visit note, add two more diagnoses (e.g. Loss of sense of smell, and SARS-CoV-2 as provisional) and save.
3. Print the visit summary from the visit history.

Expected: the Diagnoses table lists the three diagnoses the visit shows.

Actual: it lists four, with Fatigue twice.

Which earlier work introduced this visit summary PDF and the print option in the visit history, and how was it planned to ship in 3.8.0?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.
