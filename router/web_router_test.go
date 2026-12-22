package router

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRenderIndexPageStampsSeoTitle(t *testing.T) {
	page := []byte(`<html><head><title>old</title>` +
		"<meta\n  name=\"title\"\n  content=\"old\"\n/>" +
		"<meta\n  property=\"og:title\"\n  content=\"old\"\n/>" +
		"<meta\n  name=\"twitter:title\"\n  content=\"old\"\n/>" +
		`</head></html>`)

	got := string(renderIndexPage(page, "四维API"))
	want := "四维API" + indexTitleSuffix
	assert.Contains(t, got, "<title>"+want+"</title>")
	assert.Equal(t, 3, strings.Count(got, `content="`+want+`"`))
	assert.NotContains(t, got, "old")

	// Empty system name leaves the shell untouched.
	require.Equal(t, string(page), string(renderIndexPage(page, "  ")))
}
