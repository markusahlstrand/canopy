---
"@canopy/scope-drive": minor
"@canopy/drive-vertical": minor
"@canopy/ui": patch
---

Tasks can repeat: daily, weekly, monthly or yearly, or every few of those ("every 2 weeks", "every 3 months"). Choose it when adding a task or in the task's dialog; a repeating task needs a due date, and starts today if none is given. Ticking one off keeps it as the record of who did it and adds the next one, due one step after the date it had, so a late tick skips nothing. Monthly and yearly repeats keep their day of the month: the 31st gives 28 February and then 31 March. Changing the due date moves the repeat with it. Unticking takes the next one back if nobody has touched it; deleting the open task or choosing "Does not repeat" ends the repeat.

The calendar shows the open task on its due date, not the repeats still to come. Migration 0023 adds the columns; the assistant's task tools over MCP accept `recurrence` too. Recurring events are not part of this.
