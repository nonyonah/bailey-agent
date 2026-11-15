"""Shared agent payment modules, also available to the development CLI.

Extend only this package's source search path; Hermes loads the same modules as
relative plugin imports without relying on a global PYTHONPATH.
"""
from pathlib import Path
__path__.append(str(Path(__file__).resolve().parents[2] / 'plugins' / 'bailey_productivity'))
