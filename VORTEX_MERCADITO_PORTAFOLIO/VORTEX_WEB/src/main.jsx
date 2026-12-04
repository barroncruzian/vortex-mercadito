import React from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.jsx';
import './styles.css';
import {applyTheme} from './theme.js';

applyTheme();

// Si algo falla al dibujar una pantalla, muestra un aviso con botón en vez de dejar la página en blanco.
class Boundary extends React.Component{
  constructor(p){super(p);this.state={error:null}}
  static getDerivedStateFromError(error){return {error}}
  componentDidCatch(error){console.error(error)}
  render(){
    if(!this.state.error)return this.props.children;
    return <div style={{padding:40,color:'#F1F4F9',fontFamily:'Segoe UI,Arial,sans-serif'}}><h2>Algo salió mal en esta pantalla</h2><p style={{color:'#FF8995'}}>{String(this.state.error?.message||this.state.error)}</p><button className="primary-button" onClick={()=>this.setState({error:null})}>Reintentar</button> <button className="secondary-button" onClick={()=>location.reload()}>Recargar página</button></div>;
  }
}
createRoot(document.getElementById('root')).render(<Boundary><App /></Boundary>);
