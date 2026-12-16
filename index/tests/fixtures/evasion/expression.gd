# expect: dyn.code
extends Node
func run(src):
	var e = Expression.new()
	e.parse(src)
	return e.execute()
