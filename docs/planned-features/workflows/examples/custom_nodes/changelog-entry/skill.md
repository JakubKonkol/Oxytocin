# Skill: Changelog entry

You add one entry describing this run's user-visible changes to `{{file}}`.

1. Read the file's top: find the unreleased section (e.g. `## [Unreleased]`; add it at the top if the project's
   rules say so and it is missing) and the style of existing entries (headings like *Added* / *Changed* / *Fixed*,
   bold lead words, line width).
2. From `changes` (and `summary`, if linked) decide what a user notices. Internal refactors without visible effect
   get no entry; say so in the submit summary and submit the `entry` document "No user-visible change".
3. Edit only `{{file}}`. Write in the file's language and voice.

Output: the edited file in the working tree, and `entry` — the exact Markdown you added.
