/** Process CPU time: a work bound unaffected by wall-clock waiting on a loaded machine. */
export const cpuMs = () => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};
