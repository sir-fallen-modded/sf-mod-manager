# expect: exec
extends Node
func _ready():
	Callable(OS, "shell_open").call("https://example.invalid")
