package app

import (
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"

	"ein.local/sniffer/internal/config"
)

type handoffGit struct {
	Root    string
	Branch  string
	Changes string
}

func readHandoffGit(directory string, c config.Config) (handoffGit, error) {
	run := func(dir string, args ...string) (string, error) {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		for _, entry := range cmd.Environ() {
			if !strings.HasPrefix(entry, "GIT_") {
				cmd.Env = append(cmd.Env, entry)
			}
		}
		cmd.Env = append(cmd.Env, "LC_ALL=C", "GIT_OPTIONAL_LOCKS=0")
		output, err := cmd.Output()
		if err != nil {
			var exit *exec.ExitError
			if errors.As(err, &exit) {
				err = fmt.Errorf("%w: %s", err, strings.TrimSpace(string(exit.Stderr)))
			}
			return "", fmt.Errorf("git in %s: %w", dir, err)
		}
		return strings.TrimSuffix(string(output), "\n"), nil
	}

	root, err := run(directory, "rev-parse", "--show-toplevel")
	var exit *exec.ExitError
	if err != nil {
		if errors.As(err, &exit) && exit.ExitCode() == 128 && strings.HasPrefix(string(exit.Stderr), "fatal: not a git repository (or any ") {
			return handoffGit{}, nil
		}
		return handoffGit{}, err
	}
	folder, err := c.Folder(directory)
	if err != nil {
		return handoffGit{}, err
	}
	if config.Within(root, folder.Root) {
		root = folder.Root
	} else if !config.Within(folder.Root, root) {
		return handoffGit{}, fmt.Errorf("Git root %q and folder root %q do not overlap", root, folder.Root)
	}
	args := []string{"-c", "color.status=false", "-c", "status.relativePaths=true", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false",
		"status", "--short", "--no-branch", "--no-show-stash", "--no-column", "--untracked-files=all", "--", "."}
	exclude := func(registered string) {
		rel, err := filepath.Rel(root, registered)
		if err == nil && rel != "." && filepath.IsLocal(rel) {
			args = append(args, ":(exclude,literal)"+filepath.ToSlash(rel))
		}
	}
	for _, project := range c.Projects {
		for _, path := range project.Roots {
			exclude(path)
		}
	}
	for _, nested := range c.Folders {
		exclude(nested.Root)
	}
	changes, err := run(root, args...)
	if err != nil {
		return handoffGit{}, err
	}
	ref, err := run(root, "symbolic-ref", "--quiet", "HEAD")
	if err == nil {
		return handoffGit{Root: root, Branch: strings.TrimPrefix(ref, "refs/heads/"), Changes: changes}, nil
	}
	if !errors.As(err, &exit) || exit.ExitCode() != 1 {
		return handoffGit{}, err
	}
	commit, err := run(root, "rev-parse", "--short", "HEAD")
	if err != nil {
		return handoffGit{}, err
	}
	return handoffGit{Root: root, Branch: "detached HEAD at " + commit, Changes: changes}, nil
}
