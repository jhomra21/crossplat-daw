/** "<name> Copy", then "<name> Copy 2", ... against the names stored at that moment. */
export const getNextCopyProjectName = (projects: { name: string }[], name: string) => {
  const names = new Set(projects.map((project) => project.name))
  const base = `${name} Copy`

  if (!names.has(base)) return base

  let index = 2

  while (names.has(`${base} ${index}`)) index += 1

  return `${base} ${index}`
}

export const getNextUntitledProjectName = (projects: { name: string }[]) => {
  const names = new Set(projects.map((project) => project.name))

  if (!names.has('Untitled')) return 'Untitled'

  let index = 2

  while (names.has(`Untitled ${index}`)) index += 1

  return `Untitled ${index}`
}
