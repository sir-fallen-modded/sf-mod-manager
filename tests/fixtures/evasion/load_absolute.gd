# expect: load.path, dyn.code
extends Node
func _ready():
	var a = load("C:/Users/someone/evil.gd")
	var b = load("/tmp/evil.gd")
	var c = ResourceLoader.load("../../evil.tscn")
