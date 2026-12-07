import canopyLogo from "../src-tauri/icons/canopy.svg";

export function App() {
	return (
		<main className="app">
			<div className="app-brand">
				<img src={canopyLogo} alt="" width={96} height={96} />
				<h1>Canopy</h1>
			</div>
		</main>
	);
}
