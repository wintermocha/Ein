package app

import (
	"os"

	"ein.local/sniffer/internal/config"
)

func (a app) projectList(args []string) error {
	f := a.flags("project list")
	candidate := f.Bool("ein-config-stdin", false, "preview Ein project registrations from stdin")
	if err := parse(f, args); err != nil {
		return err
	}
	read := os.ReadFile
	if *candidate {
		// Keep EIN_CONFIG as the base for relative paths without publishing the candidate.
		read = func(string) ([]byte, error) { return a.readInput("-", 1<<20) }
	}
	c, err := config.LoadWithEinConfigReader(a.paths, read)
	if err != nil {
		return err
	}
	return a.json(c.Projects)
}
