# Autonomous Legacy Refactor

Die beiden Dateien unter `.claude/` ins Zielrepository kopieren. Vom Repository-Stamm aus starten. Voraussetzungen sind Git mit konfigurierter Commit-Identität, Python 3.9 oder neuer, eine POSIX-Shell und Claude Code mit Dynamic Workflows. Der Controller verwendet die Agenten- und Effort-Schnittstelle des ursprünglichen Workflows. Die Dateien werden lokal ausgeführt.

## Aufruf

Beispiel für ein pytest-Projekt mit installierten Abhängigkeiten:

    Starte /autonomous-legacy-refactor mit targetDir="src", frozenGlob="test_*_frozen.py", verifyCmd='python -m pytest -o junit_family=xunit1 --junitxml="$REFACTOR_JUNIT_FILE"' und maxReviewRounds=2.

`verifyCmd` ist ein vom Betreiber vorgegebener Shellbefehl. Er läuft jeweils auf einem frischen, temporären Checkout des exakten Commits. Er muss Abhängigkeiten dort finden oder selbst bereitstellen. Temporäre Testergebnisse außerhalb des Checkouts oder in ignorierten Pfaden schreiben. Für jeden neuen Frozen-Testpfad muss mindestens ein tatsächlich ausgeführter, erfolgreicher Test nachgewiesen sein. Der Beispielbefehl liefert JUnit-XML mit einem Dateipfad pro Testfall. Für andere Runner entweder dasselbe XML-Format nach `REFACTOR_JUNIT_FILE` schreiben oder aus den tatsächlichen Runner-Ereignissen eine JSON-Liste ausgeführter repo-relativer Testdateien nach `REFACTOR_EXECUTED_FILE` exportieren. Die erwarteten Pfade stehen separat als JSON in `REFACTOR_FROZEN_FILES`. Fehlende Belege blockieren den Freeze.

## Dauer und Wiederaufnahme

Standardmäßig sucht der Workflow nach jeder Gruppe von bis zu acht Kandidaten erneut. Bereits belegte Modulpfade sowie deren Eltern und Kinder sind gesperrt. Offene Reviews aus dem Ledger werden vor der ersten Suchrunde am vorhandenen Branch und SHA erneut getestet und begutachtet. Ein in dieser Session neu zurückgestellter Review bleibt für die nächste Session offen. Ein frischer Lauf berücksichtigt auch ältere, noch nicht integrierte Kandidaten-Commits.

`maxCandidates` begrenzt eine Gruppe, `maxDiscoveryRounds` die Suchrunden (Standard 20), `maxMinutes` die angestrebte Sitzungsdauer (Standard 1440 Minuten bzw. 24 Stunden). Die Uhr wird mit den Antworten des Git-Helfers aktualisiert. Laufende Aufrufe können das Zeitlimit überschreiten. Die Rückgabe unterscheidet leere Suche (`no_candidates`), ausschließlich überlappende Vorschläge (`no_progress`), Rundengrenze (`paused_round_limit`), Zeit- und Budgetpause. Ein neuer Aufruf nutzt denselben lokalen Git-Ledger. Die Ergebnisse sind Kandidaten-Branches.

## Verhalten

- Die bisherigen Parameter für Modelle, Effort, Kandidaten, Fixes, Reviews und Gateway-Retries bleiben erhalten. `maxRetries` zählt wie bisher die Gesamtversuche. Wartezeiten verdoppeln sich, sofern die Runtime Timer bereitstellt. `verifyTimeoutSeconds` begrenzt einen Testlauf (Standard 900). Ein verfügbares Tokenbudget wird vor Agentenaufrufen geprüft; das Speichern eines erreichten Zustands wird auch beim Budgetstopp versucht.
- Agenten entwerfen Änderungen als Unified Diffs. Der Git-Helfer prüft Pfade, Linienlimit und Frozen-Dateien, verwendet einen privaten Index und aktualisiert den Kandidaten-Branch mit Prüfung des vorherigen SHA. Ein fehlerhafter Dependency-Break blockiert den Kandidaten. Der Ausgangsbranch und sein Arbeitsbaum bleiben beim regulären Ablauf erhalten.
- Ein Review gilt für genau einen Commit. Bei einem Fix in der letzten erlaubten Reviewrunde bleibt der Kandidat nach erfolgreichen Tests auf `needs_review`. Mit zwei Runden kann der zweite Review den Fix freigeben. `blockers: null` bedeutet, dass für den aktuellen Commit keine Blockerliste bestätigt wurde.
- Queue, Ledger und Markdown-Bericht liegen unter `$(git rev-parse --git-common-dir)/autonomous-legacy-refactor/`. Der Ledger enthält auch Notizen und Spezifikation. Alte terminale Einträge aus `.refactor/ledger.json` werden bei der Auswahl berücksichtigt. Neue Ledger-Einträge sind nach Basis-SHA und Kandidaten-ID eindeutig. Ein neuer Lauf behält Kandidaten mit `needs_review` für die Prüfung auf ihrem bestehenden Branch. Bereits versuchte Pfade derselben Basis werden bei der nächsten Suche ausgespart. Frühere Versuche bleiben erhalten. Der Workflow führt keinen Merge oder Push aus.
- Die Workflow-Runtime führt Shellbefehle über Agenten aus. Ein Agent übermittelt das JSON-Ergebnis des Helfers. Die Vertrauensgrenze schließt diesen Transport und den konfigurierten Testbefehl ein.

## Regressionstests

Im Repository-Stamm mit Node.js: `node tests/regression.cjs`. Der Harness simuliert die Agentenantworten und führt Git, den Python-Helfer und einen kleinen Projekt-Testbefehl in temporären Repositories aus. Der Testbefehl führt die Frozen-Dateien aus und schreibt daraus das JSON-Manifest oder einen JUnit-Bericht. Ein Lauf mit dem jeweiligen Projekt und Modell prüft zusätzlich die reale Agenten- und Testrunner-Integration.
