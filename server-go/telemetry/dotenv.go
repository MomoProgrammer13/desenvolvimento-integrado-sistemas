package telemetry

import (
	"bufio"
	"os"
	"strings"
)

// loadDotEnv carrega variáveis de ambiente dos arquivos informados (em ordem de
// prioridade), preenchendo apenas chaves ainda não definidas no ambiente.
func loadDotEnv(paths ...string) {
	for _, p := range paths {
		f, err := os.Open(p)
		if err != nil {
			continue
		}
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			key, val, ok := parseDotEnvLine(sc.Text())
			if !ok {
				continue
			}
			if _, exists := os.LookupEnv(key); !exists {
				_ = os.Setenv(key, val)
			}
		}
		_ = f.Close()
	}
}

func parseDotEnvLine(raw string) (string, string, bool) {
	line := strings.TrimSpace(raw)
	if line == "" || strings.HasPrefix(line, "#") {
		return "", "", false
	}
	if strings.HasPrefix(line, "export ") || strings.HasPrefix(line, "export\t") {
		line = strings.TrimSpace(line[len("export"):])
	}
	key, val, found := strings.Cut(line, "=")
	if !found {
		return "", "", false
	}
	key = strings.TrimSpace(key)
	if key == "" {
		return "", "", false
	}
	val = strings.TrimSpace(val)
	if len(val) > 0 && (val[0] == '"' || val[0] == '\'') {
		q := val[0]
		if end := findClosingQuote(val[1:], q); end >= 0 {
			val = val[1 : 1+end]
		}
		return key, val, true
	}
	if idx := strings.Index(val, " #"); idx >= 0 {
		val = strings.TrimSpace(val[:idx])
	} else if idx := strings.Index(val, "\t#"); idx >= 0 {
		val = strings.TrimSpace(val[:idx])
	} else if strings.HasPrefix(val, "#") {
		val = ""
	}
	return key, val, true
}

func findClosingQuote(s string, q byte) int {
	escaped := false
	for i := 0; i < len(s); i++ {
		if q == '"' && !escaped && s[i] == '\\' {
			escaped = true
			continue
		}
		if !escaped && s[i] == q {
			return i
		}
		escaped = false
	}
	return -1
}
