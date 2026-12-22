import * as cp from 'child_process';
import * as fs from 'fs';

/**
 * Asynchronously opens the given folder.
 *
 * If opening is successful it resolves the promise with the child process.
 *
 * If opening fails it rejects the promise with an error instance.
 * @param folderPath Absolute path to the folder
 * @returns A child process instance
 */
export async function openFolder(folderPath: string): Promise<cp.ChildProcess> {
  // Checks if path exists
  if (!fs.existsSync(folderPath)) {
    throw new Error(`The given folder path: "${folderPath}" does not exists!`);
  }

  // Resolve OS file explorer binary without invoking a shell
  let command = '';
  switch (process.platform) {
    case 'win32':
      command = 'explorer.exe';
      break;
    case 'linux':
      command = 'xdg-open';
      break;
    case 'darwin':
      command = 'open';
      break;
    default:
      throw new Error(
        `Cannot open folder because the platform: "${process.platform}" is not supported!`
      );
  }

  return new Promise<cp.ChildProcess>((resolve, reject) => {
    const folderProcess = cp.spawn(command, [folderPath], {
      detached: true,
      stdio: 'ignore',
    });

    const onSpawn = () => {
      folderProcess.off('error', onError);
      resolve(folderProcess);
    };

    const onError = (err: Error) => {
      folderProcess.off('spawn', onSpawn);
      reject(err);
    };

    folderProcess.once('spawn', onSpawn);
    folderProcess.once('error', onError);
  });
}
