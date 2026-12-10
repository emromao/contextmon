import { commands as parse } from './bash-parse'
import { FILE_VIEWS } from './cut'

const commands = (command: string, withText = false) => command.length > 10_000 ? undefined : parse(command, withText)

/**
 * The command inside its wrappers, as typed: bash-parse peels a `( … )`, assignments and the wrappers it knows
 * (env, timeout, sudo with its options, …); a leading `cd <dir>` goes; `ssh` or a program in `extraWrappers`
 * (matched on its basename) gives its last single-quoted argument, peeled again. Undefined when more than one
 * command is left (a pipe, `;`, `&&`, `||`, a `$( )`) or the command does not parse.
 */
export function peel(command: string, extraWrappers: readonly string[]): string | undefined {
  const all = commands(command, true)
  if (all === undefined) return undefined
  // A leading cd changes the folder, not what the command prints.
  while (all.length > 1 && all[0]!.name === 'cd') all.shift()
  if (all.length !== 1) return undefined
  const { name, args, text, raw = [] } = all[0]!
  if (name === 'ssh' || extraWrappers.includes(name)) {
    const k = raw.findLastIndex((word, i) => i > 0 && word.startsWith("'"))
    if (k > 0 && args[k - 1] !== undefined) return peel(args[k - 1]!, extraWrappers)
  }
  return text
}

// cd moves the folder, and echo and printf print the model's own separators: none of them prints file text.
const BETWEEN_VIEWS: readonly string[] = ['cd', 'echo', 'printf']

/**
 * Whether a line of several commands only views files: each command apart from `cd`, `echo` and `printf` is a file
 * view (`cd x; sed -n 1,40p a; echo ---; sed -n 1,40p b`, `cat a | head -50`). peel gives no command for such a line.
 * shortcut: `commands` leaves out a command whose name is an expansion (`"$tool"; cat a`), as peel does, so the output of
 * that command passes whole beside the view; count the unread names in `commands` when that output must take a cut.
 */
export function viewsFiles(command: string): boolean {
  const views = commands(command)?.filter(c => !BETWEEN_VIEWS.includes(c.name))
  return views !== undefined && views.length > 0 && views.every(c => FILE_VIEWS.includes(c.name))
}
